import path from "node:path";

import {
  DpsLogFollower,
  DpsSessionLogFollower,
  FishNetStatusTracker,
  LiveCombatService,
} from "@kar-mi/spirit-vale-tools-combat";
import type { CharacterViewState } from "@kar-mi/spirit-vale-tools-character";
import { loadBundledMobRewardCatalog } from "@kar-mi/spirit-vale-tools-rewards";
import type { RateSnapshot } from "@kar-mi/spirit-vale-tools-metrics";
import { SafeSaveQueue } from "@spiritvale/ui-core/safe-save";
import { getForegroundProcess, hideWindowFromTaskbar, setWindowClickThrough } from "@spiritvale/ui-core/win32";
import type { WindowPlacementStore } from "@spiritvale/ui-core/window-placement";
import { DisposableStore, onceWindowEvent } from "@spiritvale/ui-core/window-lifecycle";
import { BrowserView, BrowserWindow, GlobalShortcut, Screen } from "electrobun/bun";

import type {
  KeybindAction,
  RateTotals,
  OverlayCharacterState,
  OverlayControlState,
  OverlayRpc,
  OverlaySettingsState,
  OverlayStatus,
  OverlayStatusState,
  OverlayViewState,
  RequiredStatusCategory,
} from "../app-types.ts";
import { KEYBIND_ACTIONS, METER_STAT_TYPE_CYCLE } from "../app-types.ts";
import { missingRequiredStatuses } from "../required-statuses.ts";
import { detectedPersonalName } from "../personal-character.ts";
import { personalExperience } from "../personal-experience.ts";
import { personalResources } from "../personal-resources.ts";
import { OverlayLogClock } from "../live-log-clock.ts";
import { emptyMeterState, overlayMeterState } from "../meter-presentation.ts";
import { OverlayPublishCadence } from "../publish-cadence.ts";
import { OverlayStatusLinger } from "../status-linger.ts";
import {
  loadOverlaySettings,
  normalizeSingleShortcut,
  normalizeOverlaySettings,
  saveOverlaySettings,
  unionDisplayBounds,
  type DisplayInfo,
  type OverlayElementId,
  type PrimaryDisplayOffset,
} from "../settings.ts";
import { anchorOffset, repositionElement } from "../anchors.ts";

const LIVE_LOG_POLL_MS = 250;
const AUTO_HIDE_POLL_MS = 400;
const GAME_PROCESS_NAME = "spiritvale.exe";
const METER_PUBLISH_MS = 1_000;
/** Timeline buckets retained per encounter. Beyond this, adjacent buckets merge. */
const TIMELINE_POINTS = 720;
const EXPERIENCE_REQUIREMENTS = loadBundledMobRewardCatalog().experienceRequirements;
const KEYBIND_LABELS: Record<KeybindAction, string> = {
  toggleLock: "lock/unlock",
  resetSession: "reset",
  toggleOverlayVisible: "show/hide",
  cycleMeterStatType: "cycle party meter",
  openLiveDeathLog: "open live death log",
};

/** The overlay's XP and gold tiles read from (and can reset) a tracker owned centrally, shared with the Rewards window, so both stay in sync. */
export interface XpTrackerSource {
  getSnapshot(): RateSnapshot;
  getCoinsSnapshot(): RateTotals;
  reset(): void;
  resetCoins(): void;
  subscribe(listener: () => void): () => void;
}

export interface OverlayWindowOptions {
  logDirectory: string;
  getCharacterState: () => CharacterViewState;
  subscribeCharacter: (listener: (state: CharacterViewState) => void) => () => void;
  xp: XpTrackerSource;
  settingsPath?: string;
  placements?: WindowPlacementStore;
  lockOnCreate?: boolean;
  onReset?: () => Promise<void>;
  onOpenLiveDeathLog?: () => Promise<void> | void;
  onLiveLogPathChanged?: (path: string | undefined) => void;
  onSettingsStateChanged?: (state: OverlaySettingsState) => void;
  onClosed?: () => void;
}

export async function createOverlayWindow(options: OverlayWindowOptions) {
  // The overlay window spans every display (not just the primary one) so elements can be dragged
  // onto a second monitor. Element x/y are stored relative to this union's origin; `primaryOffset`
  // translates the primary display's own origin into that space, used to keep freshly-defaulted
  // elements and pre-v5 saved layouts (which assumed a single, primary-only window) landing on the
  // primary display rather than at the union's top-left corner, which may be an unrelated monitor.
  const displays = Screen.getAllDisplays();
  const primary = displays.find((display) => display.isPrimary) ?? Screen.getPrimaryDisplay();
  const bounds = unionDisplayBounds(displays.length > 0 ? displays.map((display) => display.bounds) : [primary.bounds]);
  const primaryOffset: PrimaryDisplayOffset = { x: primary.bounds.x - bounds.x, y: primary.bounds.y - bounds.y };
  // Same window-relative coordinate space as everything else, plus each display's stable id, so
  // an element can be pinned ("lock to this screen") to whichever one it's currently on.
  const displayInfos: DisplayInfo[] = (displays.length > 0 ? displays : [primary]).map((display) => ({
    id: display.id,
    x: display.bounds.x - bounds.x,
    y: display.bounds.y - bounds.y,
    width: display.bounds.width,
    height: display.bounds.height,
  }));
  let settings = await loadOverlaySettings(options.settingsPath, bounds, primaryOffset, displayInfos);
  if (options.lockOnCreate) settings.locked = true;
  let characterState = options.getCharacterState();
  // One service aggregates DPS, TPS and HPS from the same events, retaining bounded per-encounter
  // buckets and the latest finished encounter rather than the session's hits.
  let meter = createLiveMeter();
  let statusTracker = new FishNetStatusTracker();
  const liveLogOverride = process.env.SPIRIT_VALE_COMBAT_LOG;
  const liveLog = liveLogOverride
    ? new DpsLogFollower(liveLogOverride)
    : new DpsSessionLogFollower(options.logDirectory);
  let status: OverlayStatus = "waiting";
  let statusDetail = liveLogOverride
    ? `Looking for ${path.basename(liveLogOverride)}…`
    : "Looking for a combat session…";
  let overlayWindow: BrowserWindow;
  let polling = false;
  let shuttingDown = false;
  let closedCallbackSent = false;
  let overlayVisible = true;
  // Set whenever visibility is changed by the user directly (F9, or the Settings window's
  // Hide/Show button), cleared when they manually show it again. While engaged, the auto-hide
  // poll below leaves visibility alone entirely — refocusing the game must not undo a manual hide.
  let manualHideEngaged = false;
  const shortcutRegistered = new Map<KeybindAction, boolean>();
  const shortcutErrors = new Map<KeybindAction, string>();
  const logClock = new OverlayLogClock();
  let hasMeterRecord = false;
  const publishCadence = new OverlayPublishCadence(METER_PUBLISH_MS);
  const statusLinger = new OverlayStatusLinger();
  let lastPersonalName = detectedPersonalName(characterState);
  let lastControlJson: string | undefined;
  let lastCharacterJson: string | undefined;
  let lastStatusesJson: string | undefined;
  let lastMeterJson: string | undefined;
  let unsubscribeCharacter = () => {};
  const lifecycle = new DisposableStore();

  const persistence = new SafeSaveQueue<typeof settings>({
    label: "overlay settings",
    save: (value) => saveOverlaySettings(value, options.settingsPath),
    onWarning: (warning) => {
      status = "error";
      statusDetail = warning ?? "Could not save overlay settings";
      publishControl();
    },
  });

  const overlayRpc = BrowserView.defineRPC<OverlayRpc>({
    maxRequestTime: 30_000,
    handlers: {
      requests: {
        getState: () => viewState(),
        setLocked: ({ locked }) => {
          updateLocked(locked);
          return controlState();
        },
        setElementEnabled: ({ id, enabled }) => setElementEnabled(id, enabled),
        setElementPosition: ({ id, x, y }) => {
          const element = settings.elements[id];
          const cascaded = repositionElement(settings.elements, id, { x, y, width: element.width, height: element.height });
          settings = normalizeOverlaySettings({ ...settings, elements: cascaded }, bounds, primaryOffset, displayInfos);
          persist();
          publishControl();
          return controlState();
        },
        setElementBounds: ({ id, x, y, width, height }) => {
          const cascaded = repositionElement(settings.elements, id, { x, y, width, height });
          settings = normalizeOverlaySettings({ ...settings, elements: cascaded }, bounds, primaryOffset, displayInfos);
          persist();
          publishControl();
          return controlState();
        },
        setElementOpacity: ({ id, opacity }) => {
          const element = settings.elements[id];
          settings = normalizeOverlaySettings({
            ...settings,
            elements: { ...settings.elements, [id]: { ...element, opacity } },
          }, bounds, primaryOffset, displayInfos);
          persist();
          publishControl();
          return controlState();
        },
        setElementAnchor: ({ id, parentId, matchWidth, matchHeight }) => setElementAnchor(id, parentId, matchWidth, matchHeight),
        setElementDisplayLock: ({ id, displayId }) => setElementDisplayLock(id, displayId),
        setElementGrowthDirection: ({ id, direction }) => {
          const element = settings.elements[id];
          settings = normalizeOverlaySettings({
            ...settings,
            elements: { ...settings.elements, [id]: { ...element, growthDirection: direction } },
          }, bounds, primaryOffset, displayInfos);
          persist();
          publishControl();
          return controlState();
        },
        setElementColor: ({ id, color }) => {
          const element = settings.elements[id];
          settings = normalizeOverlaySettings({
            ...settings,
            elements: { ...settings.elements, [id]: { ...element, fillColor: color } },
          }, bounds, primaryOffset, displayInfos);
          persist();
          publishControl();
          return controlState();
        },
        setOverlayVisible: ({ visible }) => setOverlayVisibleManually(visible),
        setAutoHideWhenUnfocused: ({ enabled }) => updateAutoHideWhenUnfocused(enabled),
        setShortcut: ({ action, shortcut }) => setShortcut(action, shortcut),
        setRequiredStatuses: ({ category, statusIds }) => setRequiredStatuses(category, statusIds),
        resetXpTracker: () => {
          options.xp.reset();
          publishCharacter();
          return overlayCharacterState();
        },
        resetGoldTracker: () => {
          options.xp.resetCoins();
          publishCharacter();
          return overlayCharacterState();
        },
      },
      messages: {},
    },
  });

  overlayWindow = new BrowserWindow({
    title: "Spirit Vale Overlay",
    url: "views://overlayview/index.html",
    frame: bounds,
    titleBarStyle: "hidden",
    transparent: true,
    hidden: true,
    rpc: overlayRpc,
  });
  overlayWindow.setAlwaysOnTop(true);
  hideWindowFromTaskbar(overlayWindow.ptr);
  setWindowClickThrough(overlayWindow.ptr, settings.locked);
  overlayWindow.showInactive();
  lifecycle.add(onceWindowEvent(overlayWindow, "close", () => {
    void shutdown();
    notifyClosed();
  }));
  for (const action of KEYBIND_ACTIONS) {
    shortcutRegistered.set(action, registerShortcut(action, settings.shortcuts[action]));
  }

  const pollTimer = setInterval(() => void pollLiveLog(), LIVE_LOG_POLL_MS);
  const autoHideTimer = setInterval(() => checkAutoHide(), AUTO_HIDE_POLL_MS);
  unsubscribeCharacter = options.subscribeCharacter((next) => {
    characterState = next;
    const personalName = detectedPersonalName(characterState);
    // What the linger is holding belongs to whoever was being tracked; carrying it across a
    // character switch would show their buffs on the new one.
    if (personalName !== lastPersonalName) statusLinger.reset();
    lastPersonalName = personalName;
    meter.setPersonalName(personalName);
    publishControl();
    publishCharacter();
    publishStatuses(relativeNowMs() ?? 0, true);
    publishMeter(true);
  });
  const unsubscribeXp = options.xp.subscribe(() => publishCharacter());

  if (options.lockOnCreate) persistence.schedule(settings);
  void pollLiveLog();

  return {
    show: () => updateOverlayVisible(true),
    activate: () => updateOverlayVisible(true),
    close: async () => {
      await shutdown();
      overlayWindow.close();
      notifyClosed();
    },
    getSettingsState: () => settingsState(),
    setLocked: updateLocked,
    setElementEnabled,
    setOverlayVisible: (visible: boolean) => { setOverlayVisibleManually(visible); },
    setAutoHideWhenUnfocused: updateAutoHideWhenUnfocused,
    setShortcut,
    setRequiredStatuses,
  };

  function controlState(): OverlayControlState {
    return {
      locked: settings.locked,
      personalName: detectedPersonalName(characterState),
      status,
      statusDetail,
      elements: settings.elements,
      meterStatType: settings.meterStatType,
      shortcuts: settings.shortcuts,
      shortcutErrors: Object.fromEntries(shortcutErrors),
      overlayVisible,
      requiredStatuses: settings.requiredStatuses,
      primaryDisplay: { x: primaryOffset.x, y: primaryOffset.y, width: primary.bounds.width, height: primary.bounds.height },
      displays: displayInfos,
      autoHideWhenUnfocused: settings.autoHideWhenUnfocused,
    };
  }

  function settingsState(): OverlaySettingsState {
    const control = controlState();
    return {
      locked: control.locked,
      personalName: control.personalName,
      elements: control.elements,
      shortcuts: control.shortcuts,
      shortcutErrors: control.shortcutErrors,
      overlayVisible: control.overlayVisible,
      requiredStatuses: control.requiredStatuses,
      autoHideWhenUnfocused: control.autoHideWhenUnfocused,
    };
  }

  function overlayCharacterState(): OverlayCharacterState {
    const resources = personalResources(characterState.records);
    const experience = personalExperience(characterState.snapshot, EXPERIENCE_REQUIREMENTS);
    return {
      ...resources,
      ...experience,
      ...(characterState.weight ? { weight: characterState.weight } : {}),
      xp: options.xp.getSnapshot(),
      gold: options.xp.getCoinsSnapshot(),
    };
  }

  function overlayStatusState(nowMs: number): OverlayStatusState {
    const personalName = detectedPersonalName(characterState);
    // Statuses with no data-mine icon (a small upstream gap, e.g. SlowImmunity/BlindImmunity) are
    // omitted entirely rather than shown as a text-initials placeholder.
    // The server drops and re-adds a nearby player's group boons within a fraction of a second, so
    // the toggles they land in are held briefly across that gap. Doing it here rather than per tile
    // means the missing-status warnings below see the held set too and stop flashing in sympathy.
    const activeStatuses = statusLinger.apply(
      statusTracker.getActiveStatusesForName(personalName, nowMs)
        .filter((activeStatus) => activeStatus.spriteId !== undefined),
      nowMs,
    );
    // This split is mirrored by the pickers in ../required-statuses.ts; keep both in sync.
    const buffs = activeStatuses.filter((activeStatus) => !activeStatus.isDebuff && activeStatus.expiresAtMs !== undefined);
    const toggles = activeStatuses.filter((activeStatus) => activeStatus.expiresAtMs === undefined);
    return {
      buffs,
      debuffs: activeStatuses.filter((activeStatus) => activeStatus.isDebuff && activeStatus.expiresAtMs !== undefined),
      toggles,
      missingStatuses: {
        buffs: missingRequiredStatuses(settings.requiredStatuses.buffs, buffs),
        toggles: missingRequiredStatuses(settings.requiredStatuses.toggles, toggles),
      },
    };
  }

  function viewState(): OverlayViewState {
    const nowMs = relativeNowMs() ?? 0;
    const meterState = meter.getState(nowMs);
    const record = meterState.current ?? meterState.latestFinished;
    publishCadence.recordMeterState(meterState.current !== undefined);
    hasMeterRecord = record !== undefined;
    return {
      control: controlState(),
      character: overlayCharacterState(),
      statuses: overlayStatusState(nowMs),
      meter: overlayMeterState(record, settings.meterStatType, nowMs),
    };
  }

  function updateLocked(locked: boolean): void {
    settings.locked = locked;
    setWindowClickThrough(overlayWindow.ptr, locked);
    persist();
    publishControl();
  }

  function setElementEnabled(id: OverlayElementId, enabled: boolean): OverlayControlState {
    const element = settings.elements[id];
    settings = normalizeOverlaySettings({
      ...settings,
      elements: { ...settings.elements, [id]: { ...element, enabled } },
    }, bounds, primaryOffset, displayInfos);
    persist();
    publishControl();
    return controlState();
  }

  function setElementAnchor(
    id: OverlayElementId,
    parentId: OverlayElementId | undefined,
    matchWidth: boolean,
    matchHeight: boolean,
  ): OverlayControlState {
    const element = settings.elements[id];
    // Anchoring pins the element at its current on-screen position relative to the parent; it
    // doesn't jump there. Clearing (parentId undefined) just leaves it wherever it last was.
    const anchor = parentId
      ? { parentId, ...anchorOffset(settings.elements, id, parentId), matchWidth, matchHeight }
      : undefined;
    settings = normalizeOverlaySettings({
      ...settings,
      elements: { ...settings.elements, [id]: { ...element, anchor } },
    }, bounds, primaryOffset, displayInfos);
    persist();
    publishControl();
    return controlState();
  }

  function setElementDisplayLock(id: OverlayElementId, displayId: number | undefined): OverlayControlState {
    const element = settings.elements[id];
    settings = normalizeOverlaySettings({
      ...settings,
      elements: { ...settings.elements, [id]: { ...element, lockedDisplayId: displayId } },
    }, bounds, primaryOffset, displayInfos);
    persist();
    publishControl();
    return controlState();
  }

  function setRequiredStatuses(category: RequiredStatusCategory, statusIds: string[]): OverlayControlState {
    settings = normalizeOverlaySettings({
      ...settings,
      requiredStatuses: { ...settings.requiredStatuses, [category]: statusIds },
    }, bounds, primaryOffset, displayInfos);
    persist();
    publishControl();
    publishStatuses(relativeNowMs() ?? 0, true);
    return controlState();
  }

  function setShortcut(action: KeybindAction, shortcut: string): OverlayControlState {
    const normalized = normalizeSingleShortcut(action, shortcut);
    const collidingAction = KEYBIND_ACTIONS.find((other) => other !== action && settings.shortcuts[other] === normalized);
    if (normalized !== shortcut || collidingAction) {
      shortcutErrors.set(action, collidingAction
        ? `Choose a shortcut that isn't already used for ${KEYBIND_LABELS[collidingAction]}.`
        : "Choose a supported shortcut.");
      publishControl();
      return controlState();
    }
    if (normalized === settings.shortcuts[action] && shortcutRegistered.get(action)) return controlState();

    const previousShortcut = settings.shortcuts[action];
    if (shortcutRegistered.get(action)) GlobalShortcut.unregister(previousShortcut);
    let registered = registerShortcut(action, normalized);
    if (registered) {
      settings = { ...settings, shortcuts: { ...settings.shortcuts, [action]: normalized } };
      shortcutErrors.delete(action);
      persist();
    } else {
      registered = registerShortcut(action, previousShortcut);
      shortcutErrors.set(action, `${normalized} is unavailable; the previous shortcut was restored.`);
    }
    shortcutRegistered.set(action, registered);
    publishControl();
    return controlState();
  }

  function updateOverlayVisible(visible: boolean): void {
    overlayVisible = visible;
    if (visible) overlayWindow.showInactive();
    else overlayWindow.hide();
    publishControl();
  }

  /** Every user-facing visibility toggle (F9, the Settings window's Hide/Show button) goes through
      here rather than `updateOverlayVisible` directly, so `manualHideEngaged` tracks it correctly. */
  function setOverlayVisibleManually(visible: boolean): OverlayControlState {
    manualHideEngaged = !visible;
    updateOverlayVisible(visible);
    return controlState();
  }

  function updateAutoHideWhenUnfocused(enabled: boolean): OverlayControlState {
    settings.autoHideWhenUnfocused = enabled;
    persist();
    publishControl();
    return controlState();
  }

  /** Polled on a timer. Only acts when auto-hide is on and the user hasn't manually hidden the
      overlay. The game and this app's own windows (Settings, the Tools launcher, etc. — all one
      process) count as the same "should be visible" bucket, since switching between them isn't
      "tabbing away." Anything else hides it; switching back to either shows it again. */
  function checkAutoHide(): void {
    if (!settings.autoHideWhenUnfocused || manualHideEngaged) return;
    const foreground = getForegroundProcess();
    if (!foreground) return;
    const isOwnApp = foreground.pid === process.pid;
    const isGame = !isOwnApp && foreground.exeName.toLowerCase() === GAME_PROCESS_NAME;
    if (isOwnApp || isGame) {
      if (!overlayVisible) updateOverlayVisible(true);
    } else if (overlayVisible) {
      updateOverlayVisible(false);
    }
  }

  function cycleMeterStatType(): void {
    const currentIndex = METER_STAT_TYPE_CYCLE.indexOf(settings.meterStatType);
    const next = METER_STAT_TYPE_CYCLE[(currentIndex + 1) % METER_STAT_TYPE_CYCLE.length]!;
    settings = { ...settings, meterStatType: next };
    persist();
    publishControl();
    publishMeter(true);
  }

  function registerShortcut(action: KeybindAction, shortcut: string): boolean {
    const registered = GlobalShortcut.register(shortcut, () => {
      if (shuttingDown) return;
      if (action === "toggleLock") updateLocked(!settings.locked);
      else if (action === "toggleOverlayVisible") setOverlayVisibleManually(!overlayVisible);
      else if (action === "cycleMeterStatType") cycleMeterStatType();
      else if (action === "openLiveDeathLog") {
        void options.onOpenLiveDeathLog?.();
      }
      else if (action === "resetSession" && options.onReset) {
        void options.onReset().catch(() => {
          shortcutErrors.set(action, "Could not reset the capture session.");
          publishControl();
        });
      }
    });
    if (!registered) shortcutErrors.set(action, `${shortcut} is unavailable; it may already be in use.`);
    return registered;
  }

  function persist(): void {
    persistence.schedule(settings);
  }

  function publishControl(force = false): void {
    if (shuttingDown) return;
    const next = controlState();
    const json = JSON.stringify(next);
    if (!force && json === lastControlJson) return;
    lastControlJson = json;
    try { overlayRpc.send.controlChanged(next); } catch { /* View may still be connecting. */ }
    options.onSettingsStateChanged?.(settingsState());
  }

  function publishCharacter(force = false): void {
    if (shuttingDown) return;
    const next = overlayCharacterState();
    const json = JSON.stringify(next);
    if (!force && json === lastCharacterJson) return;
    lastCharacterJson = json;
    try { overlayRpc.send.characterChanged(next); } catch { /* View may still be connecting. */ }
  }

  function publishStatuses(nowMs: number, force = false): void {
    if (shuttingDown) return;
    const next = overlayStatusState(nowMs);
    const json = JSON.stringify(next);
    if (!force && json === lastStatusesJson) return;
    lastStatusesJson = json;
    try { overlayRpc.send.statusesChanged(next); } catch { /* View may still be connecting. */ }
  }

  function publishMeter(force = false): void {
    if (shuttingDown) return;
    if (!publishCadence.shouldPublishMeter(Date.now(), force)) return;
    const nowMs = relativeNowMs() ?? 0;
    const liveState = meter.getState(nowMs);
    const record = liveState.current ?? liveState.latestFinished;
    publishCadence.recordMeterState(liveState.current !== undefined);
    if (liveState.current === undefined) publishCadence.reset();
    hasMeterRecord = record !== undefined;
    const next = record ? overlayMeterState(record, settings.meterStatType, nowMs) : emptyMeterState();
    const json = JSON.stringify(next);
    if (!force && json === lastMeterJson) return;
    lastMeterJson = json;
    try { overlayRpc.send.meterChanged(next); } catch { /* View may still be connecting. */ }
  }

  async function pollLiveLog(): Promise<void> {
    if (polling || shuttingDown) return;
    polling = true;
    try {
      const batch = await liveLog.poll();
      options.onLiveLogPathChanged?.(batch.path ?? liveLogOverride);
      if (batch.reset) {
        // Only the meter starts over: resetting the session is about the damage numbers. The status
        // tracker deliberately survives, because it is the only record of what is currently active -
        // the game states buffs on apply/refresh and never re-states them for a new log session, so
        // rebuilding it here would blank the buff tiles until every buff happened to be recast.
        // Statuses that genuinely stop applying still clear themselves: they time out via advance(),
        // and a relog or zone change sends an actorIdentity "reset" the tracker already acts on.
        meter = createLiveMeter();
        logClock.rotate();
        publishCadence.reset();
        hasMeterRecord = false;
      }
      for (const { event, observedAtMs } of batch.events) {
        const timelineMs = logClock.observe(observedAtMs);
        if (event.kind === "actorIdentity") {
          meter.consumeIdentity(event, timelineMs);
          // A zone transition or relog clears the tracker outright, so there is nothing left for the
          // linger to be holding open. Note this is deliberately not done for `batch.reset`, where
          // the tracker's view of the world survives on purpose.
          if (event.operation === "reset") statusLinger.reset();
          statusTracker.consumeIdentity(event);
        } else {
          meter.consumeCombat(event, timelineMs);
          statusTracker.consume(event, timelineMs);
        }
      }
      if (batch.events.length > 0) publishCadence.observeEvents();
      const nowMs = relativeNowMs();
      if (nowMs !== undefined) {
        meter.advance(nowMs);
        statusTracker.advance(nowMs);
      }
      const fileName = path.basename(batch.path ?? liveLogOverride ?? "combat.jsonl");
      if (batch.missing) {
        status = "waiting";
        statusDetail = `Waiting for ${fileName}`;
      } else if (batch.events.length > 0) {
        status = "capturing";
        statusDetail = batch.invalidLines > 0 ? `Reading ${fileName} with skipped lines` : `Reading ${fileName}`;
      } else {
        status = hasMeterRecord ? "ready" : "waiting";
        statusDetail = `Watching ${fileName}`;
      }
      publishControl();
      publishStatuses(nowMs ?? 0);
      if (batch.reset) {
        publishMeter(true);
      } else if (publishCadence.hasActiveMeter()) publishMeter();
    } catch {
      status = "error";
      statusDetail = `Could not read ${path.basename(liveLogOverride ?? "combat.jsonl")}`;
      publishControl();
    } finally {
      polling = false;
    }
  }

  function relativeNowMs(): number | undefined {
    return logClock.nowMs();
  }

  function createLiveMeter(): LiveCombatService {
    return new LiveCombatService({
      personalName: detectedPersonalName(characterState),
      timelinePoints: TIMELINE_POINTS,
    });
  }

  async function shutdown(): Promise<void> {
    if (shuttingDown) return;
    shuttingDown = true;
    lifecycle.dispose();
    clearInterval(pollTimer);
    clearInterval(autoHideTimer);
    unsubscribeCharacter();
    unsubscribeCharacter = () => {};
    unsubscribeXp();
    for (const action of KEYBIND_ACTIONS) {
      if (shortcutRegistered.get(action)) GlobalShortcut.unregister(settings.shortcuts[action]);
    }
    await persistence.flush(settings);
  }

  function notifyClosed(): void {
    if (closedCallbackSent) return;
    closedCallbackSent = true;
    options.onClosed?.();
  }
}

export type { OverlayElementId };
