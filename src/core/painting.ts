// The painting rule (dataset_format.md section 4): the cells of a painting, found by taking its
// hits in order. It must give exactly what ncros2_ut_dataset's painting.py gives; the reference
// datasets' expected.json holds the digests the tests compare against.

import { INVALID, OUT_OF_RANGE, VALID, UNKNOWN, MINIMUM, MAXIMUM, LATEST, THICKNESS, AMPLITUDE } from "./layout.ts";
import type { HitTable } from "./layout.ts";

/** What a painting shows: one entry per cell, flat (cell = i * y_size + j). */
export interface Cells {
  thicknessMm: Float32Array;
  amplitude: Float32Array;
  tofS: Float32Array;
  state: Uint8Array;
  count: Uint32Array;
  /** The row in the hits table of the cell's owner, -1 for a cell with none. */
  ownerHit: Int32Array;
}

export function emptyCells(size: number): Cells {
  return {
    thicknessMm: new Float32Array(size),
    amplitude: new Float32Array(size),
    tofS: new Float32Array(size),
    state: new Uint8Array(size),
    count: new Uint32Array(size),
    ownerHit: new Int32Array(size).fill(-1),
  };
}

/** The column a value mode compares and shows. */
export function keyColumn<T extends { thicknessMm: Float32Array; amplitude: Float32Array; tofS: Float32Array }>(
  columns: T, valueMode: number): Float32Array {
  return valueMode === THICKNESS ? columns.thicknessMm : valueMode === AMPLITUDE ? columns.amplitude : columns.tofS;
}

/** Apply every hit in order. Comparisons are on the stored float32 values. */
export function replay(hits: HitTable, cellCount: number, valueMode: number, policy: number): Cells {
  const cells = emptyCells(cellCount);
  const keys = keyColumn(hits, valueMode);
  const ownKey = keyColumn(cells, valueMode);
  for (let row = 0; row < hits.count; row++) {
    const cell = hits.cell[row];
    const state = hits.state[row];
    if (cell >= cellCount) {
      throw new Error(`hit ${row} names cell ${cell}, outside a grid of ${cellCount} cells`);
    }
    if (state === INVALID || state === OUT_OF_RANGE) {
      cells.count[cell] += 1;
      if (cells.state[cell] === UNKNOWN) {
        cells.state[cell] = state;
        cells.ownerHit[cell] = row;
      }
      continue;
    }
    if (state !== VALID) {
      continue;
    }
    cells.count[cell] += 1;
    let take = cells.state[cell] !== VALID;
    if (!take) {
      if (policy === MINIMUM) {
        take = keys[row] < ownKey[cell];
      } else if (policy === MAXIMUM) {
        take = keys[row] > ownKey[cell];
      } else if (policy === LATEST) {
        take = true;
      }
    }
    if (take) {
      cells.thicknessMm[cell] = hits.thicknessMm[row];
      cells.amplitude[cell] = hits.amplitude[row];
      cells.tofS[cell] = hits.tofS[row];
      cells.state[cell] = VALID;
      cells.ownerHit[cell] = row;
    }
  }
  return cells;
}

/** The hits of every cell (section 3.9): the hits of cell c are order[start[c] .. start[c + 1]). */
export function cellIndex(hitCells: Uint32Array, hitCount: number, cellCount: number):
  { order: Uint32Array; start: Uint32Array } {
  const start = new Uint32Array(cellCount + 1);
  for (let row = 0; row < hitCount; row++) {
    start[hitCells[row] + 1] += 1;
  }
  for (let cell = 0; cell < cellCount; cell++) {
    start[cell + 1] += start[cell];
  }
  const next = start.slice(0, cellCount);
  const order = new Uint32Array(hitCount);
  for (let row = 0; row < hitCount; row++) {
    order[next[hitCells[row]]++] = row;
  }
  return { order, start };
}
