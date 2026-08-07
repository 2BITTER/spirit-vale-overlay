import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { resolveLocalStorageRoot } from "@spiritvale/ui-core/local-storage";
import { loadJsonSettings } from "@spiritvale/ui-core/json-settings";

import {
  KEYBIND_ACTIONS,
  OVERLAY_ELEMENT_IDS,
  STATUS_GROWTH_DIRECTIONS,
  type KeybindAction,
  type OverlayElementAnchor,
  type OverlayElementId,
  type OverlayElementSettings,
  type StatType,
  type StatusGrowthDirection,
} from "./app-types.ts";
import { hasAnchorCycle, settleAnchors, type ElementsById } from "./anchors.ts";
import {
  REQUIRED_STATUS_CATEGORIES,
  normalizeRequiredStatusIds,
  type RequiredStatusCategory,
} from "./required-statuses.ts";

export { KEYBIND_ACTIONS, OVERLAY_ELEMENT_IDS };
export type { KeybindAction, OverlayElementId, OverlayElementSettings };

/** The last schema version whose element x/y were relative to the primary display only. */
const LEGACY_SINGLE_DISPLAY_SCHEMA_VERSION = 4;
const SCHEMA_VERSION = 5;

export interface OverlaySettings {
  schemaVersion: typeof SCHEMA_VERSION;
  locked: boolean;
  shortcuts: Record<KeybindAction, string>;
  elements: Record<OverlayElementId, OverlayElementSettings>;
  meterStatType: StatType;
  /** Statuses the user expects to keep up; the matching tile is highlighted while any is missing. */
  requiredStatuses: Record<RequiredStatusCategory, string[]>;
  /** Hides the overlay when neither the game nor this app has OS focus (e.g. tabbing to File Explorer). */
  autoHideWhenUnfocused: boolean;
}

const DEFAULT_SHORTCUTS: Record<KeybindAction, string> = {
  toggleLock: "F11",
  resetSession: "F5",
  openLiveDeathLog: "F6",
  toggleOverlayVisible: "F9",
  cycleMeterStatType: "F7",
};

export interface DisplayBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * Where the primary display's top-left corner sits within the overlay window's own coordinate
 * space (the union of all displays). Zero when the primary display is the union's top-left-most
 * display, which is the common case and was implicitly assumed by every pre-v5 saved layout.
 * Used to keep default/legacy element positions landing on the primary display rather than at the
 * union's origin, which may be a different, unrelated monitor.
 */
export interface PrimaryDisplayOffset {
  x: number;
  y: number;
}

const ZERO_OFFSET: PrimaryDisplayOffset = { x: 0, y: 0 };

/** A connected display's rect, in the overlay window's own coordinate space, plus its stable OS id. */
export interface DisplayInfo extends DisplayBounds {
  id: number;
}

const NO_DISPLAYS: readonly DisplayInfo[] = [];

/** The overlay window spans every display, not just the primary one, so it can host elements dragged onto a second monitor. */
export function unionDisplayBounds(displays: readonly DisplayBounds[]): DisplayBounds {
  if (displays.length === 0) return { x: 0, y: 0, width: 0, height: 0 };
  const left = Math.min(...displays.map((display) => display.x));
  const top = Math.min(...displays.map((display) => display.y));
  const right = Math.max(...displays.map((display) => display.x + display.width));
  const bottom = Math.max(...displays.map((display) => display.y + display.height));
  return { x: left, y: top, width: right - left, height: bottom - top };
}

const DEFAULT_ELEMENTS: Record<OverlayElementId, OverlayElementSettings> = {
  dpsChart: { enabled: false, opacity: 1, x: 860, y: 20, width: 462, height: 226 },
  personalDps: { enabled: false, opacity: 1, x: 862, y: 242, width: 161, height: 135 },
  partyRanking: { enabled: true, opacity: 1, x: 730, y: 540, width: 290, height: 610 },
  health: { enabled: true, opacity: 1, x: 1040, y: 910, width: 380, height: 50 },
  mana: { enabled: true, opacity: 1, x: 1430, y: 910, width: 280, height: 50 },
  characterXp: { enabled: true, opacity: 1, x: 1770, y: 1090, width: 410, height: 29 },
  jobXp: { enabled: true, opacity: 1, x: 1770, y: 1120, width: 410, height: 30 },
  weight: { enabled: true, opacity: 1, x: 1720, y: 970, width: 160, height: 60 },
  xpTracker: { enabled: true, opacity: 1, x: 1720, y: 840, width: 160, height: 120 },
  goldTracker: { enabled: true, opacity: 1, x: 1720, y: 700, width: 160, height: 120 },
  xpChart: { enabled: false, opacity: 1, x: 1040, y: 60, width: 420, height: 300 },
  buffs: { enabled: false, opacity: 1, x: 1040, y: 830, width: 380, height: 70 },
  debuffs: { enabled: false, opacity: 1, x: 1040, y: 760, width: 380, height: 60 },
  toggles: { enabled: false, opacity: 1, x: 1430, y: 840, width: 280, height: 60 },
};

export function defaultOverlaySettings(
  bounds: DisplayBounds,
  primaryOffset: PrimaryDisplayOffset = ZERO_OFFSET,
  displays: readonly DisplayInfo[] = NO_DISPLAYS,
): OverlaySettings {
  return normalizeOverlaySettings({ schemaVersion: SCHEMA_VERSION }, bounds, primaryOffset, displays);
}

export async function loadOverlaySettings(
  settingsPath: string | undefined,
  bounds: DisplayBounds,
  primaryOffset: PrimaryDisplayOffset = ZERO_OFFSET,
  displays: readonly DisplayInfo[] = NO_DISPLAYS,
): Promise<OverlaySettings> {
  return loadJsonSettings(await resolveSettingsPath(settingsPath),
    (candidate) => normalizeOverlaySettings(candidate, bounds, primaryOffset, displays),
    () => defaultOverlaySettings(bounds, primaryOffset, displays));
}

export async function saveOverlaySettings(settings: OverlaySettings, settingsPath?: string): Promise<void> {
  const target = await resolveSettingsPath(settingsPath);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, `${JSON.stringify(settings, null, 2)}\n`, "utf8");
}

export function normalizeOverlaySettings(
  candidate: unknown,
  bounds: DisplayBounds,
  primaryOffset: PrimaryDisplayOffset = ZERO_OFFSET,
  displays: readonly DisplayInfo[] = NO_DISPLAYS,
): OverlaySettings {
  const parsed = candidate && typeof candidate === "object" ? candidate as Record<string, unknown> : {};
  const isLegacySingleDisplay = parsed.schemaVersion === LEGACY_SINGLE_DISPLAY_SCHEMA_VERSION;
  const source = isLegacySingleDisplay || parsed.schemaVersion === SCHEMA_VERSION ? parsed : {};
  // Legacy (pre-v5) x/y were relative to the primary display; re-express them relative to the
  // union-of-displays origin this schema uses so saved layouts don't jump to a different monitor.
  const legacyOffset = isLegacySingleDisplay ? primaryOffset : ZERO_OFFSET;
  const sourceElements = source.elements && typeof source.elements === "object"
    ? source.elements as Record<string, unknown>
    : {};
  const elements = Object.fromEntries(OVERLAY_ELEMENT_IDS.map((id) => {
    const defaults = DEFAULT_ELEMENTS[id];
    const value = sourceElements[id] && typeof sourceElements[id] === "object"
      ? sourceElements[id] as Record<string, unknown>
      : {};
    // "Lock to this screen" narrows the element's clamp rect from the whole (multi-monitor) window
    // down to just that one display. If the locked display isn't among the currently-connected
    // ones (e.g. unplugged since it was locked), drop the lock rather than clamp against a display
    // that no longer exists — it falls back to normal whole-window bounds.
    const lockedDisplay = typeof value.lockedDisplayId === "number"
      ? displays.find((display) => display.id === value.lockedDisplayId)
      : undefined;
    // `bounds.x`/`bounds.y` are the union's ABSOLUTE screen origin (only meaningful for placing the
    // window itself) — element coordinates are window-local, always starting at (0, 0), so the
    // unlocked clamp origin is 0, not `bounds.x`. `displays[].x/y` are already window-local (bun
    // converts them at the same point it computes `primaryOffset`), so the locked case can use them
    // directly.
    const clampOriginX = lockedDisplay?.x ?? 0;
    const clampOriginY = lockedDisplay?.y ?? 0;
    const clampWidth = lockedDisplay?.width ?? bounds.width;
    const clampHeight = lockedDisplay?.height ?? bounds.height;
    const width = clampNumber(value.width, defaults.width, 160, Math.max(160, clampWidth));
    const minimumHeight = id === "health" || id === "mana" || id === "characterXp" || id === "jobXp"
      ? 24
      : id === "weight" || id === "buffs" || id === "debuffs" || id === "toggles" ? 40 : 100;
    const height = clampNumber(value.height, defaults.height, minimumHeight, Math.max(minimumHeight, clampHeight));
    return [id, {
      enabled: typeof value.enabled === "boolean" ? value.enabled : defaults.enabled,
      opacity: normalizeOpacity(value.opacity),
      x: resolveCoordinate(
        value.x, defaults.x + primaryOffset.x, legacyOffset.x,
        clampOriginX, Math.max(clampOriginX, clampOriginX + clampWidth - width),
      ),
      y: resolveCoordinate(
        value.y, defaults.y + primaryOffset.y, legacyOffset.y,
        clampOriginY, Math.max(clampOriginY, clampOriginY + clampHeight - height),
      ),
      width,
      height,
      anchor: normalizeAnchor(id, value.anchor),
      lockedDisplayId: lockedDisplay?.id,
      growthDirection: normalizeGrowthDirection(value.growthDirection),
      fillColor: normalizeFillColor(value.fillColor),
    }];
  })) as unknown as Record<OverlayElementId, OverlayElementSettings>;
  const settled = settleAnchors(dropCyclicAnchors(elements));
  const shortcuts = normalizeShortcuts(source);
  return {
    schemaVersion: SCHEMA_VERSION,
    locked: typeof source.locked === "boolean" ? source.locked : false,
    shortcuts,
    elements: settled,
    meterStatType: normalizeMeterStatType(source.meterStatType),
    requiredStatuses: normalizeRequiredStatuses(source.requiredStatuses),
    autoHideWhenUnfocused: typeof source.autoHideWhenUnfocused === "boolean" ? source.autoHideWhenUnfocused : false,
  };
}

function normalizeAnchor(id: OverlayElementId, value: unknown): OverlayElementAnchor | undefined {
  if (!value || typeof value !== "object") return undefined;
  const raw = value as Record<string, unknown>;
  const parentId = typeof raw.parentId === "string" && (OVERLAY_ELEMENT_IDS as readonly string[]).includes(raw.parentId)
    ? raw.parentId as OverlayElementId
    : undefined;
  if (!parentId || parentId === id) return undefined;
  return {
    parentId,
    offsetX: typeof raw.offsetX === "number" && Number.isFinite(raw.offsetX) ? Math.round(raw.offsetX) : 0,
    offsetY: typeof raw.offsetY === "number" && Number.isFinite(raw.offsetY) ? Math.round(raw.offsetY) : 0,
    matchWidth: typeof raw.matchWidth === "boolean" ? raw.matchWidth : false,
    matchHeight: typeof raw.matchHeight === "boolean" ? raw.matchHeight : false,
  };
}

const HEX_COLOR_PATTERN = /^#[0-9a-f]{6}$/i;

function normalizeFillColor(value: unknown): string | undefined {
  return typeof value === "string" && HEX_COLOR_PATTERN.test(value) ? value.toLowerCase() : undefined;
}

function normalizeGrowthDirection(value: unknown): StatusGrowthDirection | undefined {
  return typeof value === "string" && (STATUS_GROWTH_DIRECTIONS as readonly string[]).includes(value)
    ? value as StatusGrowthDirection
    : undefined;
}

/** Untrusted (loaded-from-disk) anchors can encode a cycle; strip any anchor that would. */
function dropCyclicAnchors(elements: ElementsById): ElementsById {
  let result = elements;
  for (const id of OVERLAY_ELEMENT_IDS) {
    if (result[id]?.anchor && hasAnchorCycle(result, id)) {
      result = { ...result, [id]: { ...result[id]!, anchor: undefined } };
    }
  }
  return result;
}

function resolveCoordinate(
  raw: unknown,
  fallback: number,
  legacyOffset: number,
  minimum: number,
  maximum: number,
): number {
  const base = typeof raw === "number" && Number.isFinite(raw) ? raw + legacyOffset : fallback;
  return Math.round(Math.max(minimum, Math.min(maximum, base)));
}

function normalizeRequiredStatuses(value: unknown): Record<RequiredStatusCategory, string[]> {
  const source = value && typeof value === "object" ? value as Record<string, unknown> : {};
  return Object.fromEntries(REQUIRED_STATUS_CATEGORIES.map(
    (category) => [category, normalizeRequiredStatusIds(category, source[category])],
  )) as Record<RequiredStatusCategory, string[]>;
}

function normalizeMeterStatType(value: unknown): StatType {
  return value === "tanked" || value === "heal" ? value : "damage";
}

export function normalizeSingleShortcut(action: KeybindAction, value: unknown): string {
  return normalizeShortcut(value, DEFAULT_SHORTCUTS[action]);
}

export function normalizeShortcuts(source: Record<string, unknown>): Record<KeybindAction, string> {
  const shortcutsSource = source.shortcuts && typeof source.shortcuts === "object"
    ? source.shortcuts as Record<string, unknown>
    : {};
  const rawByAction: Record<KeybindAction, unknown> = {
    toggleLock: shortcutsSource.toggleLock,
    resetSession: shortcutsSource.resetSession,
    openLiveDeathLog: shortcutsSource.openLiveDeathLog,
    toggleOverlayVisible: shortcutsSource.toggleOverlayVisible,
    cycleMeterStatType: shortcutsSource.cycleMeterStatType,
  };
  const shortcuts = {} as Record<KeybindAction, string>;
  for (const action of KEYBIND_ACTIONS) {
    const normalized = normalizeShortcut(rawByAction[action], DEFAULT_SHORTCUTS[action]);
    shortcuts[action] = Object.values(shortcuts).includes(normalized) ? DEFAULT_SHORTCUTS[action] : normalized;
  }
  return shortcuts;
}

function normalizeShortcut(value: unknown, fallback: string): string {
  if (typeof value !== "string") return fallback;
  const tokens = value.split("+").map((token) => token.trim()).filter(Boolean);
  if (tokens.length === 0) return fallback;
  const key = tokens.at(-1)?.toUpperCase();
  if (!key || !/^(F(?:[1-9]|1[0-9]|2[0-4])|[A-Z0-9]|SPACE|ENTER|ESCAPE|TAB|BACKSPACE|DELETE|HOME|END|PAGEUP|PAGEDOWN|ARROWUP|ARROWDOWN|ARROWLEFT|ARROWRIGHT)$/.test(key)) {
    return fallback;
  }
  const modifiers = new Set(tokens.slice(0, -1).map((token) => token.toLowerCase()));
  if ([...modifiers].some((modifier) => !["ctrl", "alt", "shift", "meta"].includes(modifier))) return fallback;
  const orderedModifiers = ["ctrl", "alt", "shift", "meta"].filter((modifier) => modifiers.has(modifier));
  return [...orderedModifiers.map((modifier) => modifier[0]!.toUpperCase() + modifier.slice(1)), key].join("+");
}

function normalizeOpacity(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 1;
  return Math.round(Math.max(0, Math.min(1, value)) * 20) / 20;
}

function clampNumber(value: unknown, fallback: number, minimum: number, maximum: number): number {
  const number = typeof value === "number" && Number.isFinite(value) ? value : fallback;
  return Math.round(Math.max(minimum, Math.min(maximum, number)));
}

async function resolveSettingsPath(settingsPath: string | undefined): Promise<string> {
  if (settingsPath) return settingsPath;
  return path.join(resolveLocalStorageRoot(), "data", "settings", "overlay.json");
}
