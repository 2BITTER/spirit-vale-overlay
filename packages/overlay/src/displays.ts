export interface DisplayRect {
  id: number;
  x: number;
  y: number;
  width: number;
  height: number;
}

function distanceToRect(point: { x: number; y: number }, rect: DisplayRect): number {
  const dx = Math.max(rect.x - point.x, 0, point.x - (rect.x + rect.width));
  const dy = Math.max(rect.y - point.y, 0, point.y - (rect.y + rect.height));
  return Math.hypot(dx, dy);
}

/**
 * The display whose rect contains `point` (e.g. an element's center), or the nearest one by edge
 * distance if the point falls in a gap between displays — monitor arrangements aren't always
 * flush, and an element can be dragged mid-drag into a gap before the drop lands it back inside
 * one. Pure and shared between bun and the view: the view uses it to decide which display an
 * element currently sits on when the user locks it there.
 */
export function containingDisplay(point: { x: number; y: number }, displays: readonly DisplayRect[]): DisplayRect | undefined {
  const containing = displays.find((display) =>
    point.x >= display.x && point.x < display.x + display.width
    && point.y >= display.y && point.y < display.y + display.height);
  if (containing) return containing;
  if (displays.length === 0) return undefined;
  return displays.reduce((nearest, display) => (distanceToRect(point, display) < distanceToRect(point, nearest) ? display : nearest));
}
