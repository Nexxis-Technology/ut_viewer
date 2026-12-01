// Where the probe is, drawn so that it never just vanishes: on the map (or the part of a chart on
// screen) it is a line across its footprint; past an edge it is an arrow on that edge, pointing the
// way the probe went, with how far past the edge it is. Pure: the panes draw what this works out.

import { fmt } from "./dom.ts";

/** The probe on the scan surface, in millimetres: its scan position and the index span of its footprint. */
export interface ProbeSpan {
  scanMm: number;
  indexLowMm: number;
  indexHighMm: number;
}

/** A rectangle on the scan surface, in millimetres. */
export interface SurfaceBounds {
  scanLow: number;
  scanHigh: number;
  indexLow: number;
  indexHigh: number;
}

/**
 * How far the span from `a` to `b` lies outside `low` to `high`: negative below it, positive above it,
 * 0 when the two overlap at all.
 */
export function outside(low: number, high: number, a: number, b: number): number {
  const [from, to] = a <= b ? [a, b] : [b, a];
  const [lowest, highest] = low <= high ? [low, high] : [high, low];
  if (to < lowest) {
    return to - lowest;
  }
  if (from > highest) {
    return from - highest;
  }
  return 0;
}

/**
 * The distance past an edge, as a label: '35 mm' when past one edge, 'scan 35 mm, index 12 mm' when past
 * two (a corner), so that the arrow's direction says which edge.
 */
export function pastText(parts: Array<{ name: string; distance: number; unit: string }>): string {
  const past = parts.filter((part) => part.distance !== 0);
  const one = (part: { distance: number; unit: string }) =>
    `${fmt(Math.abs(part.distance), Math.abs(part.distance) < 10 ? 1 : 0)}${part.unit ? ` ${part.unit}` : ""}`;
  if (past.length === 1) {
    return one(past[0]);
  }
  return past.map((part) => `${part.name} ${one(part)}`).join(", ");
}

/** Where the probe is relative to a map, in words for the probe line: empty while it is over the map. */
export function offMapText(probe: ProbeSpan, bounds: SurfaceBounds): string {
  const scan = outside(bounds.scanLow, bounds.scanHigh, probe.scanMm, probe.scanMm);
  const index = outside(bounds.indexLow, bounds.indexHigh, probe.indexLowMm, probe.indexHighMm);
  const said: string[] = [];
  if (scan !== 0) {
    said.push(`${fmt(Math.abs(scan), 0)} mm ${scan < 0 ? "before the start of" : "past the end of"} its scan axis`);
  }
  if (index !== 0) {
    said.push(`${fmt(Math.abs(index), 0)} mm ${index < 0 ? "below" : "above"} its index axis`);
  }
  return said.length ? `off the map: ${said.join(" and ")}` : "";
}

/** Where a point of a 3D scene is on screen, in pixels from the view's top left; null behind the camera. */
export function onScreen(projected: { x: number; y: number; z: number }, width: number, height: number):
  { left: number; top: number } | null {
  if (projected.z > 1) {
    return null;
  }
  return { left: (projected.x + 1) / 2 * width, top: (1 - projected.y) / 2 * height };
}

/**
 * Where to centre a label of `width` x `height` pixels beside an arrow drawn on screen from `from` to `tip`:
 * past the tip, along the arrow, `gap` pixels clear of it, so that it never covers the arrow's head.
 */
export function labelCentre(from: { left: number; top: number }, tip: { left: number; top: number }, width: number,
  height: number, gap: number): { left: number; top: number } {
  let dx = tip.left - from.left;
  let dy = tip.top - from.top;
  const length = Math.hypot(dx, dy);
  if (length < 1e-6) {
    return { left: tip.left, top: tip.top - gap - height / 2 };  // seen end on: above it
  }
  dx /= length;
  dy /= length;
  // Out to where the label's box no longer reaches back over the tip.
  const reach = gap + Math.abs(dx) * width / 2 + Math.abs(dy) * height / 2;
  return { left: tip.left + dx * reach, top: tip.top + dy * reach };
}

/** A probe marker in a 3D scene whose x is scan, y is up and z is index, all in millimetres. */
export interface Marker3d {
  /** Line segments, two points of three coordinates each. */
  points: number[];
  /** The arrow's head, a triangle to fill (three points); empty while the probe is over the map. */
  head: number[];
  /** Where the arrow starts (on the map's edge) and its tip, by which its label goes; null over the map. */
  from: [number, number, number] | null;
  tip: [number, number, number] | null;
  /** How far past the map's edge the probe is; empty while it is over the map. */
  text: string;
}

/**
 * The probe drawn on a surface at height `top`. Over the map: a line across the footprint (cut to the
 * map) with a stem up from each end, `stem` long. Off it: an arrow on the surface from the nearest point
 * of the map's edge, pointing to where the probe is, `reach` long.
 */
export function marker3d(probe: ProbeSpan, bounds: SurfaceBounds, top: number, stem: number, reach: number): Marker3d {
  const scan = outside(bounds.scanLow, bounds.scanHigh, probe.scanMm, probe.scanMm);
  const index = outside(bounds.indexLow, bounds.indexHigh, probe.indexLowMm, probe.indexHighMm);
  if (scan === 0 && index === 0) {
    const x = probe.scanMm;
    const low = Math.max(bounds.indexLow, Math.min(probe.indexLowMm, probe.indexHighMm));
    const high = Math.min(bounds.indexHigh, Math.max(probe.indexLowMm, probe.indexHighMm));
    return {
      points: [
        x, top, low, x, top, high,
        x, top, low, x, top + stem, low,
        x, top, high, x, top + stem, high,
        x, top + stem, low, x, top + stem, high,
      ],
      head: [],
      from: null,
      tip: null,
      text: "",
    };
  }
  // From the edge towards the probe: the direction it went, on the surface.
  const middle = (probe.indexLowMm + probe.indexHighMm) / 2;
  const fromX = Math.max(bounds.scanLow, Math.min(bounds.scanHigh, probe.scanMm));
  const fromZ = index === 0 ? Math.max(bounds.indexLow, Math.min(bounds.indexHigh, middle))
    : index < 0 ? bounds.indexLow : bounds.indexHigh;
  let dx = Math.sign(scan);
  let dz = Math.sign(index);
  const length = Math.hypot(dx, dz);
  dx /= length;
  dz /= length;
  const tipX = fromX + dx * reach;
  const tipZ = fromZ + dz * reach;
  // The head: a triangle back from the tip, 30 degrees either side of the shaft.
  const head = reach * 0.35;
  const back = (angle: number): [number, number] => {
    const cos = Math.cos(angle);
    const sin = Math.sin(angle);
    return [tipX - head * (dx * cos - dz * sin), tipZ - head * (dx * sin + dz * cos)];
  };
  const [leftX, leftZ] = back(Math.PI / 6);
  const [rightX, rightZ] = back(-Math.PI / 6);
  return {
    points: [fromX, top, fromZ, tipX, top, tipZ],
    head: [tipX, top, tipZ, leftX, top, leftZ, rightX, top, rightZ],
    from: [fromX, top, fromZ],
    tip: [tipX, top, tipZ],
    text: pastText([{ name: "scan", distance: scan, unit: "mm" }, { name: "index", distance: index, unit: "mm" }]),
  };
}
