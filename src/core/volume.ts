// Volumes (dataset_format.md section 5): one A-scan per cell, taken from the cell's owner; the
// rectified 8-bit form, detail levels and blocks. It must give exactly the bytes that
// ncros2_ut_dataset's volume.py gives.

import { NO_WAVEFORMS, roundHalfAway } from "./layout.ts";
import type { DatasetSource, FrameTable, HitTable, MapDefinition, SampleAxis, SegmentConfig, Waveforms }
  from "./layout.ts";
import { replay } from "./painting.ts";
import type { Cells } from "./painting.ts";

/** Per cell (flat): which beam of which frame owns it, and where that frame's data is. -1 for none. */
export interface Owners {
  cells: Cells;
  frame: Int32Array;
  beam: Int32Array;
  stream: Int32Array;
  segment: Int32Array;
  row: Int32Array;
}

export function owners(hits: HitTable, frames: FrameTable, cellCount: number, valueMode: number,
  policy: number): Owners {
  const cells = replay(hits, cellCount, valueMode, policy);
  const owned: Owners = {
    cells,
    frame: new Int32Array(cellCount).fill(-1),
    beam: new Int32Array(cellCount).fill(-1),
    stream: new Int32Array(cellCount).fill(-1),
    segment: new Int32Array(cellCount).fill(-1),
    row: new Int32Array(cellCount).fill(-1),
  };
  for (let cell = 0; cell < cellCount; cell++) {
    const hit = cells.ownerHit[cell];
    if (hit < 0) {
      continue;
    }
    const frame = hits.frame[hit];
    if (frame >= frames.count) {
      throw new Error(`hit ${hit} names frame ${frame}, but the dataset has ${frames.count} frames`);
    }
    owned.frame[cell] = frame;
    owned.beam[cell] = hits.beam[hit];
    owned.stream[cell] = frames.stream[frame];
    owned.segment[cell] = frames.segment[frame];
    owned.row[cell] = frames.row[frame];
  }
  return owned;
}

interface Pair {
  stream: number;
  segment: number;
  cells: number;
}

/** The (stream, segment) pairs that own cells, in order, each with how many cells it owns. */
function owningPairs(owned: Owners): Pair[] {
  const counts = new Map<number, number>();
  for (let cell = 0; cell < owned.stream.length; cell++) {
    if (owned.stream[cell] >= 0) {
      const key = owned.stream[cell] * 65536 + owned.segment[cell];
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }
  return [...counts.keys()].sort((a, b) => a - b)
    .map((key) => ({ stream: Math.floor(key / 65536), segment: key % 65536, cells: counts.get(key)! }));
}

/**
 * The segment whose sample axis the volume lies on: the one owning the most cells among those with
 * waveforms (the lowest stream, then segment, on a tie); null when there is none.
 */
export function depthSegment(source: DatasetSource, owned: Owners): { stream: number; segment: number } | null {
  let best: Pair | null = null;
  for (const pair of owningPairs(owned)) {
    if (source.config(pair.stream, pair.segment).encoding === "none") {
      continue;
    }
    if (best === null || pair.cells > best.cells) {
      best = pair;
    }
  }
  return best && { stream: best.stream, segment: best.segment };
}

/** The 8-bit rendering form of a percentage: min(255, floor(|percent| * 255 / 100 + 0.5)). */
export function rectify(percent: number): number {
  return Math.min(255.0, Math.floor(Math.abs(percent) * 255.0 / 100.0 + 0.5));
}

/** For each sample of the target axis, the nearest sample of the source axis (-1 for none). */
function resampleIndices(sourceAxis: SampleAxis, targetAxis: SampleAxis): Int32Array {
  const index = new Int32Array(targetAxis.size);
  for (let k = 0; k < targetAxis.size; k++) {
    const coordinate = targetAxis.origin + k * targetAxis.spacing;
    const nearest = roundHalfAway((coordinate - sourceAxis.origin) / sourceAxis.spacing);
    index[k] = nearest < 0 || nearest >= sourceAxis.size ? -1 : nearest;
  }
  return index;
}

function sameAxis(a: SampleAxis, b: SampleAxis): boolean {
  return a.size === b.size && a.origin === b.origin && a.spacing === b.spacing;
}

/** How a segment's stored samples become rectified bytes: a table for the integer encodings. */
function rectifier(config: SegmentConfig): (stored: number) => number {
  const { scale, offset } = config;
  if (config.encoding === "int8" || config.encoding === "int16") {
    const half = config.encoding === "int8" ? 128 : 32768;
    const table = new Uint8Array(2 * half);
    for (let value = -half; value < half; value++) {
      table[value + half] = rectify(value * scale + offset);
    }
    return (stored) => table[stored + half];
  }
  return (stored) => rectify(stored * scale + offset);
}

/** A rectified volume, or one detail level of it. */
export interface Volume {
  xSize: number;
  ySize: number;
  samples: number;
  /** [xSize, ySize, samples], row-major: the sample index varies fastest. */
  values: Uint8Array;
  /** [xSize, ySize]: 1 where the cell has an A-scan. */
  filled: Uint8Array;
}

export interface Assembled {
  /** Null when no cell has a waveform. */
  volume: Volume | null;
  /** [x_size, y_size] even when there is no volume. */
  filled: Uint8Array;
  axis: SampleAxis | null;
  depth: { stream: number; segment: number } | null;
}

/** How many rows of waveforms are read in one request at most. */
const READ_ROWS = 32;

/**
 * The level 0 rectified volume of a view. `progress` is called with the fraction done as the
 * waveforms are read.
 */
export function assemble(source: DatasetSource, definition: MapDefinition, owned: Owners,
  progress?: (fraction: number) => void): Assembled {
  const cellCount = definition.x_size * definition.y_size;
  const filled = new Uint8Array(cellCount);
  const depth = depthSegment(source, owned);
  if (depth === null) {
    return { volume: null, filled, axis: null, depth: null };
  }
  const axis = source.config(depth.stream, depth.segment).sample_axis!;
  const samples = axis.size;
  const values = new Uint8Array(cellCount * samples);
  const frames = source.frames();

  const pairs = owningPairs(owned);
  const total = pairs.reduce((sum, pair) => sum + pair.cells, 0);
  let done = 0;
  for (const pair of pairs) {
    const config = source.config(pair.stream, pair.segment);
    if (config.encoding === "none") {
      done += pair.cells;
      continue;
    }
    const cells: number[] = [];
    for (let cell = 0; cell < cellCount; cell++) {
      if (owned.stream[cell] === pair.stream && owned.segment[cell] === pair.segment &&
        (frames.flags[owned.frame[cell]] & NO_WAVEFORMS) === 0) {
        cells.push(cell);
      }
    }
    cells.sort((a, b) => owned.row[a] - owned.row[b] || a - b);
    const beams = config.beams.length;
    const sourceSamples = config.sample_axis!.size;
    const convert = rectifier(config);
    const index = sameAxis(config.sample_axis!, axis) ? null : resampleIndices(config.sample_axis!, axis);

    let position = 0;
    while (position < cells.length) {
      // A run of consecutive rows, read in one request.
      const first = owned.row[cells[position]];
      let end = position;
      let last = first;
      while (end < cells.length && owned.row[cells[end]] - last <= 1 && owned.row[cells[end]] - first < READ_ROWS) {
        last = owned.row[cells[end]];
        end++;
      }
      const data: Waveforms = source.waveforms(pair.stream, pair.segment, first, last - first + 1);
      for (; position < end; position++) {
        const cell = cells[position];
        const from = ((owned.row[cell] - first) * beams + owned.beam[cell]) * sourceSamples;
        const to = cell * samples;
        if (index === null) {
          for (let k = 0; k < samples; k++) {
            values[to + k] = convert(data[from + k]);
          }
        } else {
          for (let k = 0; k < samples; k++) {
            values[to + k] = index[k] >= 0 ? convert(data[from + index[k]]) : 0;
          }
        }
        filled[cell] = 1;
      }
      progress?.((done + position) / total);
    }
    done += pair.cells;
  }
  return {
    volume: { xSize: definition.x_size, ySize: definition.y_size, samples, values, filled },
    filled, axis, depth,
  };
}

/**
 * The next detail level: every size halved (rounded up), each value the maximum of the up to eight
 * it covers, a cell filled when any it covers is.
 */
export function reduce(volume: Volume): Volume {
  const { xSize, ySize, samples } = volume;
  const x2 = (xSize + 1) >> 1;
  const y2 = (ySize + 1) >> 1;
  const z2 = (samples + 1) >> 1;
  const values = new Uint8Array(x2 * y2 * z2);
  const filled = new Uint8Array(x2 * y2);
  for (let x = 0; x < xSize; x++) {
    for (let y = 0; y < ySize; y++) {
      const cell = x * ySize + y;
      const cell2 = (x >> 1) * y2 + (y >> 1);
      if (volume.filled[cell]) {
        filled[cell2] = 1;
      }
      const from = cell * samples;
      const to = cell2 * z2;
      for (let z = 0; z < samples; z++) {
        const value = volume.values[from + z];
        if (value > values[to + (z >> 1)]) {
          values[to + (z >> 1)] = value;
        }
      }
    }
  }
  return { xSize: x2, ySize: y2, samples: z2, values, filled };
}

/** The sizes of detail level `number` of a volume of the given level 0 sizes. */
export function levelSizes(xSize: number, ySize: number, samples: number, number: number):
  { xSize: number; ySize: number; samples: number } {
  for (let n = 0; n < number; n++) {
    xSize = (xSize + 1) >> 1;
    ySize = (ySize + 1) >> 1;
    samples = (samples + 1) >> 1;
  }
  return { xSize, ySize, samples };
}

/** How many detail levels a volume has: down to the level whose three sizes are all 1. */
export function levelCount(xSize: number, ySize: number, samples: number): number {
  let count = 1;
  while (xSize > 1 || ySize > 1 || samples > 1) {
    ({ xSize, ySize, samples } = levelSizes(xSize, ySize, samples, 1));
    count++;
  }
  return count;
}

/** The part of one level between two cell ranges (start inclusive, end exclusive), with all of its depth. */
export function block(volume: Volume, xRange: [number, number], yRange: [number, number]): Volume {
  const [x0, x1] = xRange;
  const [y0, y1] = yRange;
  if (!(0 <= x0 && x0 <= x1 && x1 <= volume.xSize && 0 <= y0 && y0 <= y1 && y1 <= volume.ySize)) {
    throw new Error(`block x ${x0}..${x1}, y ${y0}..${y1} is outside a level of ${volume.xSize} by ${volume.ySize} cells`);
  }
  const xSize = x1 - x0;
  const ySize = y1 - y0;
  const { samples } = volume;
  const values = new Uint8Array(xSize * ySize * samples);
  const filled = new Uint8Array(xSize * ySize);
  for (let x = 0; x < xSize; x++) {
    const from = (x0 + x) * volume.ySize + y0;
    values.set(volume.values.subarray(from * samples, (from + ySize) * samples), x * ySize * samples);
    filled.set(volume.filled.subarray(from, from + ySize), x * ySize);
  }
  return { xSize, ySize, samples, values, filled };
}

/** One frame's A-scans in percent of full scale, flat [beams, samples]; null when it has none. */
export function framePercent(source: DatasetSource, frame: number): Float32Array | null {
  const frames = source.frames();
  const config = source.config(frames.stream[frame], frames.segment[frame]);
  if (config.encoding === "none" || (frames.flags[frame] & NO_WAVEFORMS) !== 0) {
    return null;
  }
  const stored = source.waveforms(frames.stream[frame], frames.segment[frame], frames.row[frame], 1);
  const percent = new Float32Array(stored.length);
  for (let k = 0; k < stored.length; k++) {
    percent[k] = stored[k] * config.scale + config.offset;
  }
  return percent;
}
