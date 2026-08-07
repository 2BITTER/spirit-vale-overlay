import type { RPCSchema } from "electrobun";
import type { FishNetActiveStatus } from "@kar-mi/spirit-vale-tools-combat";
import type { CharacterWeight } from "@kar-mi/spirit-vale-tools-character";
import type { RateSnapshot } from "@kar-mi/spirit-vale-tools-metrics";
import type { StatType } from "@spiritvale/ui-core/stat-type-select";
import type { RequiredStatusCategory } from "./required-statuses.ts";

export type { StatType, RequiredStatusCategory };

export const OVERLAY_ELEMENT_IDS = ["dpsChart", "personalDps", "partyRanking", "health", "mana", "characterXp", "jobXp", "weight", "xpTracker", "goldTracker", "xpChart", "buffs", "debuffs", "toggles"] as const;
export type OverlayElementId = (typeof OVERLAY_ELEMENT_IDS)[number];

/** Short label describing each overlay element, shown in the settings toggle list and as an edit-mode badge on the element itself. */
export const OVERLAY_ELEMENT_LABELS: Record<OverlayElementId, string> = {
  dpsChart: "DPS chart", personalDps: "Personal DPS numbers", partyRanking: "Party DPS ranking",
  health: "HP bar", mana: "MP bar", characterXp: "Character XP bar", jobXp: "Job XP bar",
  weight: "Weight", xpTracker: "Character XP numbers", goldTracker: "Gold dropped", xpChart: "Character XP chart", buffs: "Buffs",
  debuffs: "Debuffs", toggles: "Toggles (no timer)",
};

export const KEYBIND_ACTIONS = ["toggleLock", "resetSession", "openLiveDeathLog", "toggleOverlayVisible", "cycleMeterStatType"] as const;
export type KeybindAction = (typeof KEYBIND_ACTIONS)[number];

/** Party/map meter cycles damage -> heal -> tanked -> damage on each press of its keybind. */
export const METER_STAT_TYPE_CYCLE: readonly StatType[] = ["damage", "heal", "tanked"];

/** Anchors an element to another so moving (and optionally resizing) the parent carries this one along. */
export interface OverlayElementAnchor {
  parentId: OverlayElementId;
  offsetX: number;
  offsetY: number;
  matchWidth: boolean;
  matchHeight: boolean;
}

/** Which edge a status grid (buffs/debuffs/toggles) grows from. Meaningless for non-grid elements. */
export const STATUS_GROWTH_DIRECTIONS = ["right", "left", "down", "up"] as const;
export type StatusGrowthDirection = (typeof STATUS_GROWTH_DIRECTIONS)[number];

export interface OverlayElementSettings {
  enabled: boolean;
  opacity: number;
  x: number;
  y: number;
  width: number;
  height: number;
  /** When set, x/y (and width/height if matched) are derived from the parent element rather than moved independently. */
  anchor?: OverlayElementAnchor;
  /** When set (to a `Display.id`), this element can only be moved/resized within that one display, not the whole multi-monitor window. */
  lockedDisplayId?: number;
  /** Status grids only (buffs/debuffs/toggles); undefined means "right" (the original left-to-right layout). */
  growthDirection?: StatusGrowthDirection;
  /** Resource bars only (health/mana/characterXp/jobXp); a 6-digit hex color overriding the fill's default. */
  fillColor?: string;
}

export type OverlayStatus = "waiting" | "capturing" | "ready" | "error";

export interface OverlayResource {
  current: number;
  maximum: number;
}

export interface OverlayExperienceProgress extends OverlayResource {
  capped: boolean;
}

/** A rectangle in the overlay window's own coordinate space (the union of every display). */
export interface OverlayRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** One connected display's rect, in the overlay window's own coordinate space. */
export interface OverlayDisplayInfo extends OverlayRect {
  id: number;
}

export interface OverlayControlState {
  locked: boolean;
  personalName: string;
  status: OverlayStatus;
  statusDetail: string;
  elements: Record<OverlayElementId, OverlayElementSettings>;
  /** Which metric the party/map meter currently displays. */
  meterStatType: StatType;
  shortcuts: Record<KeybindAction, string>;
  shortcutErrors: Partial<Record<KeybindAction, string>>;
  overlayVisible: boolean;
  requiredStatuses: Record<RequiredStatusCategory, string[]>;
  /** Where the primary display sits within the overlay window; edit-mode chrome centers on this, not the whole (multi-monitor) window. */
  primaryDisplay: OverlayRect;
  /** Every connected display's rect, for the per-element "lock to this screen" option. */
  displays: OverlayDisplayInfo[];
  /** Hides the overlay when neither the game nor this app has OS focus (e.g. tabbing to File Explorer). */
  autoHideWhenUnfocused: boolean;
}

export interface OverlayCharacterState {
  health?: OverlayResource;
  mana?: OverlayResource;
  characterXp?: OverlayExperienceProgress;
  jobXp?: OverlayExperienceProgress;
  weight?: CharacterWeight;
  /** Character XP and gold dropped come from the same value-agnostic rate tracker. */
  xp: RateSnapshot;
  gold: RateTotals;
}

/**
 * A tracker snapshot without its bucket timeline.
 *
 * Gold has no chart, so publishing its timeline would serialize an hour of one-second buckets
 * (~127KB) on every `publishCharacter`, and retain that again in the `lastCharacterJson` dedupe
 * string, for data nothing reads. XP keeps its timeline because the XP chart draws from it.
 */
export type RateTotals = Omit<RateSnapshot, "timeline">;

export interface OverlayStatusState {
  buffs?: FishNetActiveStatus[];
  debuffs?: FishNetActiveStatus[];
  toggles?: FishNetActiveStatus[];
  /** Of those, the ones not currently active — non-empty means the tile is highlighted. */
  missingStatuses: Record<RequiredStatusCategory, string[]>;
}

export interface OverlayMeterPoint {
  elapsedMs: number;
  dps: number;
}

export interface OverlayMeterActor {
  actorId: number;
  displayName: string;
  archetype?: number;
  dps: number;
}

export interface OverlayMeterState {
  /** True when the chart represents the configured personal actor rather than the map total. */
  personalChart: boolean;
  chartDurationMs: number;
  chart: OverlayMeterPoint[];
  partyDurationMs: number;
  party: OverlayMeterActor[];
  personal?: {
    archetype?: number;
    currentDps: number;
    damage: number;
    critRate?: number;
  };
}

export interface OverlayViewState {
  control: OverlayControlState;
  character: OverlayCharacterState;
  statuses: OverlayStatusState;
  meter: OverlayMeterState;
}

/** The subset consumed by the separate Settings window. */
export interface OverlaySettingsState {
  locked: boolean;
  personalName: string;
  elements: Record<OverlayElementId, OverlayElementSettings>;
  shortcuts: Record<KeybindAction, string>;
  shortcutErrors: Partial<Record<KeybindAction, string>>;
  overlayVisible: boolean;
  requiredStatuses: Record<RequiredStatusCategory, string[]>;
  autoHideWhenUnfocused: boolean;
}

type OverlaySharedRequests = {
  getState: { params: Record<string, never>; response: OverlayViewState };
  setLocked: { params: { locked: boolean }; response: OverlayControlState };
  setElementEnabled: {
    params: { id: OverlayElementId; enabled: boolean };
    response: OverlayControlState;
  };
  setOverlayVisible: { params: { visible: boolean }; response: OverlayControlState };
  setAutoHideWhenUnfocused: { params: { enabled: boolean }; response: OverlayControlState };
  setShortcut: { params: { action: KeybindAction; shortcut: string }; response: OverlayControlState };
  setRequiredStatuses: {
    params: { category: RequiredStatusCategory; statusIds: string[] };
    response: OverlayControlState;
  };
  resetXpTracker: { params: Record<string, never>; response: OverlayCharacterState };
  resetGoldTracker: { params: Record<string, never>; response: OverlayCharacterState };
};

export type OverlayRpc = {
  bun: RPCSchema<{
    requests: OverlaySharedRequests & {
      setElementPosition: {
        params: { id: OverlayElementId; x: number; y: number };
        response: OverlayControlState;
      };
      setElementBounds: {
        params: { id: OverlayElementId; x: number; y: number; width: number; height: number };
        response: OverlayControlState;
      };
      setElementOpacity: {
        params: { id: OverlayElementId; opacity: number };
        response: OverlayControlState;
      };
      /** `parentId: undefined` clears the anchor, freeing the element to move independently again. */
      setElementAnchor: {
        params: { id: OverlayElementId; parentId?: OverlayElementId; matchWidth: boolean; matchHeight: boolean };
        response: OverlayControlState;
      };
      /** `displayId: undefined` clears the lock, freeing the element to move to any display again. */
      setElementDisplayLock: {
        params: { id: OverlayElementId; displayId?: number };
        response: OverlayControlState;
      };
      setElementGrowthDirection: {
        params: { id: OverlayElementId; direction: StatusGrowthDirection };
        response: OverlayControlState;
      };
      /** `color: undefined` clears the override, reverting to the resource's default fill color. */
      setElementColor: {
        params: { id: OverlayElementId; color?: string };
        response: OverlayControlState;
      };
    };
  }>;
  webview: RPCSchema<{ messages: {
    controlChanged: OverlayControlState;
    characterChanged: OverlayCharacterState;
    statusesChanged: OverlayStatusState;
    meterChanged: OverlayMeterState;
  } }>;
};
