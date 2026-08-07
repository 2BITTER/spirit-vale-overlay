import { describe, expect, test } from "bun:test";

import { containingDisplay, type DisplayRect } from "./displays.ts";

const primary: DisplayRect = { id: 1, x: 0, y: 0, width: 1920, height: 1080 };
const secondary: DisplayRect = { id: 2, x: 1920, y: 0, width: 1920, height: 1080 };

describe("containingDisplay", () => {
  test("finds the display containing the point", () => {
    expect(containingDisplay({ x: 100, y: 100 }, [primary, secondary])?.id).toBe(1);
    expect(containingDisplay({ x: 2500, y: 100 }, [primary, secondary])?.id).toBe(2);
  });

  test("treats a display's own edges as inside it", () => {
    expect(containingDisplay({ x: 0, y: 0 }, [primary, secondary])?.id).toBe(1);
    expect(containingDisplay({ x: 1919, y: 1079 }, [primary, secondary])?.id).toBe(1);
  });

  test("falls back to the nearest display when the point is in a gap", () => {
    // A secondary display offset above and to the right, leaving a gap near the origin.
    const above: DisplayRect = { id: 3, x: 1000, y: -1080, width: 1920, height: 1080 };
    const result = containingDisplay({ x: 10, y: -10 }, [primary, above]);
    expect(result?.id).toBe(1); // closer to primary's top-left corner than to `above`
  });

  test("returns undefined for an empty display list", () => {
    expect(containingDisplay({ x: 0, y: 0 }, [])).toBeUndefined();
  });
});
