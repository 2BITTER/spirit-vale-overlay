import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  defaultOverlaySettings,
  loadOverlaySettings,
  normalizeOverlaySettings,
  saveOverlaySettings,
} from "./settings.ts";
import { requiredStatusOptions } from "./required-statuses.ts";

let temporaryRoot: string | undefined;
const bounds = { x: 0, y: 0, width: 1280, height: 720 };
const someBuffId = requiredStatusOptions("buffs")[0]!.statusId;
const someToggleId = requiredStatusOptions("toggles")[0]!.statusId;

afterEach(async () => {
  if (temporaryRoot) await rm(temporaryRoot, { recursive: true, force: true });
  temporaryRoot = undefined;
});

describe("overlay settings", () => {
  test("defaults time-series and rolling DPS tiles to off", () => {
    const settings = defaultOverlaySettings(bounds);

    expect(settings.elements.xpChart.enabled).toBe(false);
    expect(settings.elements.dpsChart.enabled).toBe(false);
    expect(settings.elements.personalDps.enabled).toBe(false);
  });

  test("uses the slim stacked XP bar layout by default", () => {
    const settings = defaultOverlaySettings({ x: 0, y: 0, width: 2560, height: 1440 });

    expect(settings.elements.characterXp).toEqual({
      enabled: true, opacity: 1, x: 1770, y: 1090, width: 410, height: 29,
    });
    expect(settings.elements.jobXp).toEqual({
      enabled: true, opacity: 1, x: 1770, y: 1120, width: 410, height: 30,
    });
  });

  test("normalizes values and clamps elements to the display", async () => {
    const settingsPath = await createSettingsPath();
    await writeFile(settingsPath, JSON.stringify({
      schemaVersion: 4,
      locked: true,
      personalName: "  Fictional Hero  ",
      elements: {
        dpsChart: { enabled: false, opacity: 0.53, x: 5000, y: -50, width: 500, height: 200 },
        personalDps: { x: Number.NaN, width: 10, height: 10 },
      },
    }), "utf8");

    const settings = await loadOverlaySettings(settingsPath, bounds);
    expect(settings.locked).toBe(true);
    expect(settings.shortcuts.toggleLock).toBe("F11");
    expect(settings.shortcuts.resetSession).toBe("F5");
    expect(settings.shortcuts.openLiveDeathLog).toBe("F6");
    expect(settings.shortcuts.toggleOverlayVisible).toBe("F9");
    expect(settings).not.toHaveProperty("personalName");
    expect(settings.elements.dpsChart).toEqual({ enabled: false, opacity: 0.55, x: 780, y: 0, width: 500, height: 200 });
    expect(settings.elements.health.opacity).toBe(1);
    expect(settings.elements.personalDps.width).toBe(160);
    expect(settings.elements.personalDps.height).toBe(100);
    expect(settings.elements.health.enabled).toBe(true);
    expect(settings.elements.health.height).toBe(50);
    expect(settings.elements.mana.enabled).toBe(true);
    expect(settings.elements.mana.height).toBe(50);
    expect(settings.elements.characterXp).toMatchObject({ enabled: true, width: 410, height: 29 });
    expect(settings.elements.jobXp).toMatchObject({ enabled: true, width: 410, height: 30 });
    expect(settings.elements.weight.enabled).toBe(true);
    expect(settings.elements.weight.height).toBe(60);
  });

  test("round-trips normalized settings", async () => {
    const settingsPath = await createSettingsPath();
    const settings = defaultOverlaySettings(bounds);
    settings.elements.partyRanking.x = 640;
    settings.elements.health.enabled = false;
    await saveOverlaySettings(settings, settingsPath);
    expect(await loadOverlaySettings(settingsPath, bounds)).toEqual(settings);
  });

  test("adds default XP bars without replacing current schema-four customizations", () => {
    const settings = normalizeOverlaySettings({
      schemaVersion: 4,
      elements: {
        health: { enabled: false, x: 25, width: 325 },
        xpTracker: { enabled: false },
      },
    }, bounds);

    expect(settings.elements.health).toMatchObject({ enabled: false, x: 25, width: 325 });
    expect(settings.elements.xpTracker.enabled).toBe(false);
    expect(settings.elements.characterXp).toMatchObject({ enabled: true, width: 410, height: 29 });
    expect(settings.elements.jobXp).toMatchObject({ enabled: true, width: 410, height: 30 });
  });

  test("defaults the gold tracker tile on, near the XP tracker", () => {
    const settings = defaultOverlaySettings({ x: 0, y: 0, width: 2560, height: 1440 });

    expect(settings.elements.goldTracker.enabled).toBe(true);
    expect(settings.elements.goldTracker).toEqual({
      enabled: true, opacity: 1, x: 1720, y: 700, width: 160, height: 120,
    });
  });

  test("allows fully transparent tiles and clamps opacity to the supported range", () => {
    const transparent = normalizeOverlaySettings({ schemaVersion: 4, elements: { dpsChart: { opacity: 0 } } }, bounds);
    const outOfRange = normalizeOverlaySettings({ schemaVersion: 4, elements: {
      dpsChart: { opacity: -0.1 },
      personalDps: { opacity: 1.1 },
    } }, bounds);

    expect(transparent.elements.dpsChart.opacity).toBe(0);
    expect(outOfRange.elements.dpsChart.opacity).toBe(0);
    expect(outOfRange.elements.personalDps.opacity).toBe(1);
  });

  test("allows resource bars to be thinner than other compact elements", () => {
    const settings = normalizeOverlaySettings({
      schemaVersion: 4,
      elements: {
        health: { height: 1 },
        characterXp: { height: 1 },
        weight: { height: 1 },
      },
    }, bounds);

    expect(settings.elements.health.height).toBe(24);
    expect(settings.elements.characterXp.height).toBe(24);
    expect(settings.elements.weight.height).toBe(40);
  });

  test("ignores retired schemas without overriding current custom heights", () => {
    const retired = normalizeOverlaySettings({
      schemaVersion: 3,
      elements: { weight: { enabled: false, height: 72 } },
    }, bounds);
    const current = normalizeOverlaySettings({
      schemaVersion: 4,
      elements: { weight: { height: 72 } },
    }, bounds);

    expect(retired.elements.weight).toMatchObject({ enabled: true, height: 60 });
    expect(current.elements.weight.height).toBe(72);
  });

  test("ignores the retired flat reset shortcut", async () => {
    const settingsPath = await createSettingsPath();
    const settings = normalizeOverlaySettings({ schemaVersion: 3, resetShortcut: "shift+ctrl+f8" }, bounds);
    expect(settings.shortcuts.resetSession).toBe("F5");
    await saveOverlaySettings(settings, settingsPath);
    expect((await loadOverlaySettings(settingsPath, bounds)).shortcuts.resetSession).toBe("F5");
  });

  test("ignores the retired flat overlay-visible shortcut", async () => {
    const settingsPath = await createSettingsPath();
    const settings = normalizeOverlaySettings({ schemaVersion: 3, overlayVisibleShortcut: "shift+ctrl+f8" }, bounds);
    expect(settings.shortcuts.toggleOverlayVisible).toBe("F9");
    await saveOverlaySettings(settings, settingsPath);
    expect((await loadOverlaySettings(settingsPath, bounds)).shortcuts.toggleOverlayVisible).toBe("F9");
  });

  test("defaults the lock shortcut to F11 and allows reassigning it", () => {
    const settings = normalizeOverlaySettings({ schemaVersion: 3 }, bounds);
    expect(settings.shortcuts.toggleLock).toBe("F11");
    const reassigned = normalizeOverlaySettings(
      { schemaVersion: 4, shortcuts: { toggleLock: "Ctrl+F1" } },
      bounds,
    );
    expect(reassigned.shortcuts.toggleLock).toBe("Ctrl+F1");
  });

  test("falls back later shortcuts to their defaults when they collide with an earlier one", () => {
    const settings = normalizeOverlaySettings(
      { schemaVersion: 4, shortcuts: { toggleLock: "F8", resetSession: "F8", toggleOverlayVisible: "F8" } },
      bounds,
    );
    expect(settings.shortcuts.toggleLock).toBe("F8");
    expect(settings.shortcuts.resetSession).toBe("F5");
    expect(settings.shortcuts.toggleOverlayVisible).toBe("F9");
  });

  test("defaults the party meter cycle shortcut to F7 and allows reassigning it", () => {
    const settings = normalizeOverlaySettings({}, bounds);
    expect(settings.shortcuts.cycleMeterStatType).toBe("F7");
    const reassigned = normalizeOverlaySettings(
      { schemaVersion: 4, shortcuts: { cycleMeterStatType: "Ctrl+F7" } },
      bounds,
    );
    expect(reassigned.shortcuts.cycleMeterStatType).toBe("Ctrl+F7");
  });

  test("arms no missing-buff warning by default", () => {
    expect(defaultOverlaySettings(bounds).requiredStatuses).toEqual({ buffs: [], toggles: [] });
  });

  test("keeps only selectable status ids for each warning category", () => {
    const settings = normalizeOverlaySettings({
      schemaVersion: 4,
      requiredStatuses: {
        buffs: [someBuffId, someBuffId, someToggleId, "NotARealStatus", 7],
        toggles: [someToggleId],
      },
    }, bounds);

    // A toggle cannot be required of the buffs tile: it never appears there, so the warning
    // could never be cleared.
    expect(settings.requiredStatuses.buffs).toEqual([someBuffId]);
    expect(settings.requiredStatuses.toggles).toEqual([someToggleId]);
  });

  test("adds the missing-buff warning field without replacing current schema-four customizations", () => {
    const settings = normalizeOverlaySettings({
      schemaVersion: 4,
      elements: { health: { enabled: false, x: 25, width: 325 } },
    }, bounds);

    expect(settings.elements.health).toMatchObject({ enabled: false, x: 25, width: 325 });
    expect(settings.requiredStatuses).toEqual({ buffs: [], toggles: [] });
  });

  test("round-trips armed statuses", async () => {
    const settingsPath = await createSettingsPath();
    const settings = defaultOverlaySettings(bounds);
    settings.requiredStatuses.buffs = [someBuffId];
    await saveOverlaySettings(settings, settingsPath);

    expect((await loadOverlaySettings(settingsPath, bounds)).requiredStatuses)
      .toEqual({ buffs: [someBuffId], toggles: [] });
  });

  test("defaults the party meter stat type to damage and normalizes invalid values", () => {
    expect(normalizeOverlaySettings({}, bounds).meterStatType).toBe("damage");
    expect(normalizeOverlaySettings({ schemaVersion: 4, meterStatType: "heal" }, bounds).meterStatType).toBe("heal");
    expect(normalizeOverlaySettings({ schemaVersion: 4, meterStatType: "tanked" }, bounds).meterStatType).toBe("tanked");
    expect(normalizeOverlaySettings({ schemaVersion: 4, meterStatType: "not-a-real-type" }, bounds).meterStatType).toBe("damage");
  });

  describe("multi-monitor migration (schema 4 -> 5)", () => {
    // A second display sitting left of primary pushes the union's origin negative; primaryOffset
    // is how far the primary display's own origin sits from that union origin.
    const wideBounds = { x: -1920, y: 0, width: 5120, height: 1440 };
    const primaryOffset = { x: 1920, y: 0 };

    test("shifts legacy (schema 4) element positions by the primary-display offset", () => {
      const settings = normalizeOverlaySettings({
        schemaVersion: 4,
        elements: { health: { x: 1040, y: 910, width: 380, height: 50 } },
      }, wideBounds, primaryOffset);

      // 1040 was relative to the primary display's own left edge; re-expressed against the union
      // origin (which is now 1920px further left) it becomes 1040 + 1920.
      expect(settings.elements.health).toMatchObject({ x: 2960, y: 910 });
      expect(settings.schemaVersion).toBe(5);
    });

    test("does not double-shift settings already on schema 5", () => {
      const settings = normalizeOverlaySettings({
        schemaVersion: 5,
        elements: { health: { x: 2960, y: 910, width: 380, height: 50 } },
      }, wideBounds, primaryOffset);

      expect(settings.elements.health).toMatchObject({ x: 2960, y: 910 });
    });

    test("is a no-op when the primary display is already the union's top-left-most display", () => {
      const settings = normalizeOverlaySettings({
        schemaVersion: 4,
        elements: { health: { x: 1040, y: 910, width: 380, height: 50 } },
      }, { x: 0, y: 0, width: 2560, height: 1440 });

      expect(settings.elements.health).toMatchObject({ x: 1040, y: 910 });
    });

    test("shifts fresh defaults onto the primary display, not the union origin", () => {
      const settings = defaultOverlaySettings(wideBounds, primaryOffset);
      expect(settings.elements.health.x).toBe(1040 + 1920);
    });
  });

  describe("anchors", () => {
    test("keeps a well-formed anchor and cascades the child's position from the parent", () => {
      const settings = normalizeOverlaySettings({
        schemaVersion: 4,
        elements: {
          health: { x: 100, y: 100, width: 300, height: 50 },
          mana: {
            x: 999, y: 999, width: 300, height: 50,
            anchor: { parentId: "health", offsetX: 0, offsetY: 60, matchWidth: false, matchHeight: false },
          },
        },
      }, bounds);

      expect(settings.elements.mana.anchor).toMatchObject({ parentId: "health", offsetX: 0, offsetY: 60 });
      // x/y come from the parent + offset, not the stale stored value.
      expect(settings.elements.mana).toMatchObject({ x: 100, y: 160 });
    });

    test("drops a self-referencing anchor", () => {
      const settings = normalizeOverlaySettings({
        schemaVersion: 4,
        elements: { health: { anchor: { parentId: "health", offsetX: 0, offsetY: 0, matchWidth: false, matchHeight: false } } },
      }, bounds);

      expect(settings.elements.health.anchor).toBeUndefined();
    });

    test("breaks a two-element cycle by dropping one side, leaving the other validly anchored", () => {
      const settings = normalizeOverlaySettings({
        schemaVersion: 4,
        elements: {
          health: { anchor: { parentId: "mana", offsetX: 0, offsetY: 0, matchWidth: false, matchHeight: false } },
          mana: { anchor: { parentId: "health", offsetX: 0, offsetY: 0, matchWidth: false, matchHeight: false } },
        },
      }, bounds);

      // Neither element anchors to something that's itself in a cycle: whichever gets cleared
      // first (by OVERLAY_ELEMENT_IDS order) becomes a root, and the other's anchor to it is then
      // perfectly valid — dropping only one side is enough to restore a valid forest.
      const anchored = [settings.elements.health.anchor, settings.elements.mana.anchor].filter(Boolean);
      expect(anchored.length).toBe(1);
    });

    test("drops an anchor pointing at a nonexistent parent id", () => {
      const settings = normalizeOverlaySettings({
        schemaVersion: 4,
        elements: { health: { anchor: { parentId: "not-a-real-element", offsetX: 0, offsetY: 0 } } },
      }, bounds);

      expect(settings.elements.health.anchor).toBeUndefined();
    });

    test("round-trips an anchor through save and load", async () => {
      const settingsPath = await createSettingsPath();
      const settings = defaultOverlaySettings(bounds);
      settings.elements.mana.anchor = { parentId: "health", offsetX: 0, offsetY: 60, matchWidth: true, matchHeight: false };
      await saveOverlaySettings(settings, settingsPath);

      const reloaded = await loadOverlaySettings(settingsPath, bounds);
      expect(reloaded.elements.mana.anchor).toEqual({ parentId: "health", offsetX: 0, offsetY: 60, matchWidth: true, matchHeight: false });
    });
  });

  describe("lock to screen", () => {
    // A secondary display to the right of primary, matching the wideBounds/primaryOffset pair
    // used in the multi-monitor migration tests above.
    const wideBounds = { x: -1920, y: 0, width: 5120, height: 1440 };
    const secondaryDisplay = { id: 2, x: 1920, y: 0, width: 1920, height: 1080 };
    const displays = [{ id: 1, x: 0, y: 0, width: 1920, height: 1080 }, secondaryDisplay];

    test("clamps a locked element to its display's rect, not the whole (union) window", () => {
      const settings = normalizeOverlaySettings({
        schemaVersion: 5,
        elements: {
          // Way outside secondaryDisplay's [1920, 3840) x-range, but well inside the 5120-wide union
          // — this is exactly the bug an earlier version of this clamp had: using the union's
          // absolute screen origin as if it were a window-local coordinate.
          health: { x: 5000, y: 900, width: 380, height: 50, lockedDisplayId: 2 },
        },
      }, wideBounds, undefined, displays);

      expect(settings.elements.health.x).toBe(secondaryDisplay.x + secondaryDisplay.width - 380);
      expect(settings.elements.health.lockedDisplayId).toBe(2);
    });

    test("an unlocked element on the same wide layout still clamps to the whole union", () => {
      const settings = normalizeOverlaySettings({
        schemaVersion: 5,
        elements: { health: { x: 5000, y: 900, width: 380, height: 50 } },
      }, wideBounds, undefined, displays);

      expect(settings.elements.health.x).toBe(wideBounds.width - 380);
      expect(settings.elements.health.lockedDisplayId).toBeUndefined();
    });

    test("drops the lock if that display is no longer connected", () => {
      const settings = normalizeOverlaySettings({
        schemaVersion: 5,
        elements: { health: { x: 100, y: 100, width: 380, height: 50, lockedDisplayId: 999 } },
      }, wideBounds, undefined, displays);

      expect(settings.elements.health.lockedDisplayId).toBeUndefined();
    });

    test("round-trips a display lock through save and load", async () => {
      const settingsPath = await createSettingsPath();
      const settings = normalizeOverlaySettings({
        schemaVersion: 5,
        elements: { health: { x: 2000, y: 100, width: 380, height: 50, lockedDisplayId: 2 } },
      }, wideBounds, undefined, displays);
      await saveOverlaySettings(settings, settingsPath);

      const reloaded = await loadOverlaySettings(settingsPath, wideBounds, undefined, displays);
      expect(reloaded.elements.health.lockedDisplayId).toBe(2);
    });
  });

  describe("status grid growth direction", () => {
    test("keeps a valid direction", () => {
      const settings = normalizeOverlaySettings({
        schemaVersion: 5,
        elements: { buffs: { growthDirection: "up" } },
      }, bounds);

      expect(settings.elements.buffs.growthDirection).toBe("up");
    });

    test("drops an invalid direction, leaving it undefined (defaults to right)", () => {
      const settings = normalizeOverlaySettings({
        schemaVersion: 5,
        elements: { buffs: { growthDirection: "sideways" } },
      }, bounds);

      expect(settings.elements.buffs.growthDirection).toBeUndefined();
    });

    test("round-trips a growth direction through save and load", async () => {
      const settingsPath = await createSettingsPath();
      const settings = defaultOverlaySettings(bounds);
      settings.elements.toggles.growthDirection = "left";
      await saveOverlaySettings(settings, settingsPath);

      const reloaded = await loadOverlaySettings(settingsPath, bounds);
      expect(reloaded.elements.toggles.growthDirection).toBe("left");
    });
  });

  describe("resource bar fill color", () => {
    test("keeps a valid 6-digit hex color, lowercased", () => {
      const settings = normalizeOverlaySettings({
        schemaVersion: 5,
        elements: { health: { fillColor: "#C2333D" } },
      }, bounds);

      expect(settings.elements.health.fillColor).toBe("#c2333d");
    });

    test.each(["red", "#fff", "#gggggg", "#12345", "rgb(1,2,3)"])(
      "drops an invalid color %p, leaving it undefined",
      (value) => {
        const settings = normalizeOverlaySettings({
          schemaVersion: 5,
          elements: { health: { fillColor: value } },
        }, bounds);

        expect(settings.elements.health.fillColor).toBeUndefined();
      },
    );

    test("round-trips a fill color through save and load", async () => {
      const settingsPath = await createSettingsPath();
      const settings = defaultOverlaySettings(bounds);
      settings.elements.mana.fillColor = "#2d69cd";
      await saveOverlaySettings(settings, settingsPath);

      const reloaded = await loadOverlaySettings(settingsPath, bounds);
      expect(reloaded.elements.mana.fillColor).toBe("#2d69cd");
    });
  });

  describe("auto-hide when unfocused", () => {
    test("defaults to false", () => {
      const settings = normalizeOverlaySettings({ schemaVersion: 5 }, bounds);

      expect(settings.autoHideWhenUnfocused).toBe(false);
    });

    test("keeps a valid boolean", () => {
      const settings = normalizeOverlaySettings({
        schemaVersion: 5,
        autoHideWhenUnfocused: true,
      }, bounds);

      expect(settings.autoHideWhenUnfocused).toBe(true);
    });

    test("drops a non-boolean value, defaulting to false", () => {
      const settings = normalizeOverlaySettings({
        schemaVersion: 5,
        autoHideWhenUnfocused: "yes",
      }, bounds);

      expect(settings.autoHideWhenUnfocused).toBe(false);
    });

    test("round-trips through save and load", async () => {
      const settingsPath = await createSettingsPath();
      const settings = defaultOverlaySettings(bounds);
      settings.autoHideWhenUnfocused = true;
      await saveOverlaySettings(settings, settingsPath);

      const reloaded = await loadOverlaySettings(settingsPath, bounds);
      expect(reloaded.autoHideWhenUnfocused).toBe(true);
    });
  });
});

async function createSettingsPath(): Promise<string> {
  temporaryRoot ??= await mkdtemp(path.join(tmpdir(), "spiritvale-overlay-settings-"));
  return path.join(temporaryRoot, "settings.json");
}
