// Coverage (dataset_format.md section 5.1): which cells of a painting the probe has been over,
// whether or not it left a measurement there. It must give exactly what ncros2_ut_dataset's
// coverage.py gives; the reference datasets' expected.json holds the digest.

import { HAS_POSITION, UNKNOWN, roundHalfAway } from "./layout.ts";
import type { DatasetSource, MapDefinition } from "./layout.ts";

/** A beam of an accepted frame landed in the cell, whatever its state. */
export const HIT = 1;
/** The probe passed over the cell between two consecutive frames of a stream. */
export const CROSSED = 2;

/** Two frames further apart than this are not one movement: the probe may have been anywhere. */
const MAX_GAP_NS = 1_000_000_000n;
/** frames.trigger_mode: accepted because the user asked, wherever the probe was. */
const COMMAND = 2;

/** The coverage flags of every cell of a painting, flat (cell = i * y_size + j). */
export function coverage(source: DatasetSource, mapId: string, painting: number): Uint8Array {
  const definition: MapDefinition = source.definition(mapId, painting);
  const { x_size: xSize, y_size: ySize } = definition;
  const flags = new Uint8Array(xSize * ySize);
  const hits = source.hits(mapId, painting);
  for (let row = 0; row < hits.count; row++) {
    flags[hits.cell[row]] |= HIT;
  }
  if (!definition.x_spacing_mm || !definition.y_spacing_mm) {
    return flags;
  }
  const frames = source.frames();
  const columnOf = (frame: number) =>
    roundHalfAway((frames.scanMm[frame] - definition.x_origin_mm) / definition.x_spacing_mm);
  // Each stream's last frame with a position; -1 for a stream that does not paint into this map.
  const last = new Map<number, number>();
  for (let stream = 0; stream < source.streamCount(); stream++) {
    const identity = source.stream(stream);
    if (definition.sources.includes(`${identity.deviceNode}:${identity.probeId}`) ||
      definition.sources.includes(identity.deviceNode)) {
      last.set(stream, -1);
    }
  }
  for (let frame = Math.max(0, definition.first_frame); frame < frames.count; frame++) {
    const stream = frames.stream[frame];
    const previous = last.get(stream);
    if (previous === undefined || (frames.flags[frame] & HAS_POSITION) === 0) {
      continue;
    }
    last.set(stream, frame);
    if (previous < 0 || frames.triggerMode[frame] === COMMAND || frames.triggerMode[previous] === COMMAND) {
      continue;
    }
    const apart = frames.stampNs[frame] - frames.stampNs[previous];
    if (apart < 0n || apart > MAX_GAP_NS) {
      continue;
    }
    // The columns strictly between the two frames', where they are on the grid.
    const from = columnOf(previous);
    const to = columnOf(frame);
    const low = Math.max(0, Math.min(from, to) + 1);
    const high = Math.min(xSize, Math.max(from, to));
    if (low >= high) {
      continue;
    }
    for (const beam of source.config(stream, frames.segment[frame]).beams) {
      const row = roundHalfAway((frames.indexMm[frame] + beam.apex_x_mm - definition.y_origin_mm) /
        definition.y_spacing_mm);
      if (row < 0 || row >= ySize) {
        continue;
      }
      for (let column = low; column < high; column++) {
        flags[column * ySize + row] |= CROSSED;
      }
    }
  }
  return flags;
}

/** Whether a cell with these flags and this state was missed: the probe was there and nothing was measured. */
export function isMissed(flags: number, state: number): boolean {
  return flags !== 0 && state === UNKNOWN;
}
