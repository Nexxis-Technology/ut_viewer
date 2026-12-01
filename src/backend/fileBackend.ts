// The file backend: the viewer's data interface answered from a dataset file opened directly. It
// holds no ROS and no server; the view logic is src/core, which the conformance tests hold to the
// format's reference implementation.

import type { DatasetDescription, FrameData, HitAtCell, MapCells, MapChanges, View, VolumeBlock, VolumeInfo }
  from "../api/types.ts";
import { coverage } from "../core/coverage.ts";
import { openDataset } from "../core/h5source.ts";
import { HAS_POSITION, NO_WAVEFORMS, POLICY_NAMES, VALUE_MODE_NAMES } from "../core/layout.ts";
import type { DatasetSource } from "../core/layout.ts";
import { cellIndex } from "../core/painting.ts";
import { assemble, block, depthSegment, framePercent, levelCount, levelSizes, owners, reduce } from "../core/volume.ts";
import type { Owners, Volume } from "../core/volume.ts";

/** The largest level 0 volume the backend will hold in memory. */
const VOLUME_LIMIT_BYTES = 2 * 1024 ** 3;
/** How many views' owners are remembered. */
const OWNERS_KEPT = 4;

function viewKey(view: View): string {
  return `${view.mapId}/${view.painting}/${view.valueMode}/${view.policy}`;
}

export class FileBackend {
  private readonly source: DatasetSource;
  private readonly ownersOf = new Map<string, Owners>();
  private readonly indexOf = new Map<string, { order: Uint32Array; start: Uint32Array }>();
  private readonly coverageOf = new Map<string, Uint8Array>();
  /** The levels of one view's volume, level 0 first, each made when first asked for. */
  private volume: { key: string; levels: Volume[]; depth: { stream: number; segment: number } } | null = null;
  /** Called with the fraction done while a volume is put together. */
  onProgress: ((fraction: number) => void) | null = null;

  private constructor(source: DatasetSource) {
    this.source = source;
  }

  static async open(path: string): Promise<FileBackend> {
    return new FileBackend(await openDataset(path));
  }

  /** A backend over a dataset that is already open (the tests give it datasets no file holds). */
  static over(source: DatasetSource): FileBackend {
    return new FileBackend(source);
  }

  close(): void {
    this.source.close();
  }

  describe(): DatasetDescription {
    const source = this.source;
    const frames = source.frames();
    let first: bigint | null = null;
    let last: bigint | null = null;
    let positioned = 0;
    for (let frame = 0; frame < frames.count; frame++) {
      positioned += frames.flags[frame] & HAS_POSITION;
      const stamp = frames.stampNs[frame];
      first = first === null || stamp < first ? stamp : first;
      last = last === null || stamp > last ? stamp : last;
    }
    return {
      live: false,
      structureRevision: 0,
      path: source.path,
      form: source.info.form === "final" ? "final" : "working",
      hasPublic: source.hasPublic,
      swmr: source.swmr,
      formatVersion: source.formatVersion,
      datasetId: source.datasetId,
      created: source.created,
      info: source.info,
      frames: source.frameCount,
      positionedFrames: positioned,
      firstStampNs: first === null ? null : first.toString(),
      lastStampNs: last === null ? null : last.toString(),
      streams: [...Array(source.streamCount()).keys()].map((stream) => ({
        ...source.stream(stream),
        segments: [...Array(source.segmentCount(stream)).keys()].map((segment) => ({
          config: source.config(stream, segment),
          rows: source.segmentRows(stream, segment),
        })),
      })),
      maps: source.mapIds().map((id) => ({
        id,
        paintings: [...Array(source.paintingCount(id)).keys()].map((painting) => ({
          definition: source.definition(id, painting),
          hits: source.hits(id, painting).count,
        })),
      })),
      labelledFrames: source.labels().size,
    };
  }

  getMap(view: View): MapCells {
    const owned = this.owners(view);
    // Coverage is the painting's, whatever the value mode and policy.
    const painting = `${view.mapId}/${view.painting}`;
    let flags = this.coverageOf.get(painting);
    if (flags === undefined) {
      flags = coverage(this.source, view.mapId, view.painting);
      this.coverageOf.set(painting, flags);
    }
    return {
      view,
      revision: this.source.frameCount,
      definition: this.source.definition(view.mapId, view.painting),
      thicknessMm: owned.cells.thicknessMm,
      amplitude: owned.cells.amplitude,
      tofS: owned.cells.tofS,
      state: owned.cells.state,
      count: owned.cells.count,
      coverage: flags,
      ownerHit: owned.cells.ownerHit,
      ownerFrame: owned.frame,
      ownerBeam: owned.beam,
    };
  }

  /** A file opened directly is read once: nothing changes after that. */
  getChanges(view: View, _sinceRevision: number): MapChanges {
    this.checked(view);
    return {
      view, revision: this.source.frameCount, structureRevision: 0, cells: new Uint32Array(0),
      thicknessMm: new Float32Array(0), amplitude: new Float32Array(0), tofS: new Float32Array(0),
      state: new Uint8Array(0), count: new Uint32Array(0), coverage: new Uint8Array(0), ownerHit: new Int32Array(0),
      ownerFrame: new Int32Array(0), ownerBeam: new Int32Array(0),
    };
  }

  getVolumeInfo(view: View): VolumeInfo {
    const source = this.source;
    const definition = source.definition(view.mapId, view.painting);
    const owned = this.owners(view);
    const depth = depthSegment(source, owned);
    if (depth === null) {
      return { view, revision: source.frameCount, available: false, axis: null, depthStream: -1, depthSegment: -1,
        velocityMS: null, filledCells: 0, levels: [] };
    }
    const config = source.config(depth.stream, depth.segment);
    const axis = config.sample_axis!;
    const frames = source.frames();
    let filled = 0;
    for (let cell = 0; cell < owned.frame.length; cell++) {
      if (owned.frame[cell] >= 0 && (frames.flags[owned.frame[cell]] & NO_WAVEFORMS) === 0 &&
        source.config(owned.stream[cell], owned.segment[cell]).encoding !== "none") {
        filled++;
      }
    }
    const levels = [...Array(levelCount(definition.x_size, definition.y_size, axis.size)).keys()]
      .map((number) => levelSizes(definition.x_size, definition.y_size, axis.size, number));
    return {
      view, revision: source.frameCount, available: true, axis, depthStream: depth.stream, depthSegment: depth.segment,
      velocityMS: config.acquisition?.velocity_m_s ?? null, filledCells: filled, levels,
    };
  }

  getVolumeBlock(view: View, level: number, xRange: [number, number], yRange: [number, number]): VolumeBlock {
    const part = block(this.level(view, level), xRange, yRange);
    return { level, xRange, yRange, samples: part.samples, values: part.values, filled: part.filled,
      depthStream: this.volume!.depth.stream, depthSegment: this.volume!.depth.segment };
  }

  getBScan(frame: number): FrameData {
    const source = this.source;
    const frames = source.frames();
    if (!Number.isInteger(frame) || frame < 0 || frame >= frames.count) {
      throw new Error(`There is no frame ${frame}: the dataset has ${frames.count} frames.`);
    }
    const stream = frames.stream[frame];
    const segment = frames.segment[frame];
    const row = source.segmentRow(stream, segment, frames.row[frame]);
    return {
      frame,
      stampNs: frames.stampNs[frame].toString(),
      stream, segment,
      row: frames.row[frame],
      flags: frames.flags[frame],
      scanMm: frames.scanMm[frame],
      indexMm: frames.indexMm[frame],
      scanCount: frames.scanCount[frame],
      indexCount: frames.indexCount[frame],
      triggerMode: frames.triggerMode[frame],
      label: source.labels().get(frame) ?? "",
      deviceNode: source.stream(stream).deviceNode,
      probeId: source.stream(stream).probeId,
      config: source.config(stream, segment),
      ...row,
      waveforms: framePercent(source, frame),
    };
  }

  getFramesAt(view: View, cell: number): HitAtCell[] {
    const source = this.source;
    const definition = source.definition(view.mapId, view.painting);
    const cellCount = definition.x_size * definition.y_size;
    if (!Number.isInteger(cell) || cell < 0 || cell >= cellCount) {
      throw new Error(`There is no cell ${cell}: the map has ${cellCount} cells.`);
    }
    const hits = source.hits(view.mapId, view.painting);
    const key = `${view.mapId}/${view.painting}`;
    let index = this.indexOf.get(key);
    if (index === undefined) {
      index = cellIndex(hits.cell, hits.count, cellCount);
      this.indexOf.set(key, index);
    }
    const owner = this.owners(view).cells.ownerHit[cell];
    const frames = source.frames();
    const found: HitAtCell[] = [];
    for (let position = index.start[cell]; position < index.start[cell + 1]; position++) {
      const hit = index.order[position];
      const frame = hits.frame[hit];
      found.push({
        hit, frame,
        beam: hits.beam[hit],
        state: hits.state[hit],
        thicknessMm: hits.thicknessMm[hit],
        amplitude: hits.amplitude[hit],
        tofS: hits.tofS[hit],
        stampNs: frames.stampNs[frame].toString(),
        stream: frames.stream[frame],
        owner: hit === owner,
      });
    }
    return found;
  }

  // -- views -------------------------------------------------------------------------------------
  private checked(view: View): void {
    const source = this.source;
    if (!source.mapIds().includes(view.mapId)) {
      throw new Error(`The dataset has no map '${view.mapId}'.`);
    }
    if (!Number.isInteger(view.painting) || view.painting < 0 || view.painting >= source.paintingCount(view.mapId)) {
      throw new Error(`Map '${view.mapId}' has no painting ${view.painting}.`);
    }
    if (VALUE_MODE_NAMES[view.valueMode] === undefined) {
      throw new Error(`${view.valueMode} is not a value mode.`);
    }
    if (POLICY_NAMES[view.policy] === undefined) {
      throw new Error(`${view.policy} is not a policy.`);
    }
  }

  private owners(view: View): Owners {
    const key = viewKey(view);
    let owned = this.ownersOf.get(key);
    if (owned === undefined) {
      this.checked(view);
      const definition = this.source.definition(view.mapId, view.painting);
      owned = owners(this.source.hits(view.mapId, view.painting), this.source.frames(),
        definition.x_size * definition.y_size, view.valueMode, view.policy);
      if (this.ownersOf.size >= OWNERS_KEPT) {
        this.ownersOf.delete(this.ownersOf.keys().next().value!);
      }
    } else {
      this.ownersOf.delete(key);  // put back as the most recent
    }
    this.ownersOf.set(key, owned);
    return owned;
  }

  private level(view: View, number: number): Volume {
    const key = viewKey(view);
    if (this.volume?.key !== key) {
      const info = this.getVolumeInfo(view);
      if (!info.available) {
        throw new Error("This view has no volume: none of its cells has a waveform.");
      }
      const bytes = info.levels[0].xSize * info.levels[0].ySize * info.levels[0].samples;
      if (bytes > VOLUME_LIMIT_BYTES) {
        throw new Error(`This view's volume is ${(bytes / 1024 ** 3).toFixed(1)} GB, more than the ` +
          `${VOLUME_LIMIT_BYTES / 1024 ** 3} GB this viewer holds in memory.`);
      }
      this.volume = null;  // let the previous view's volume go before the next is made
      const definition = this.source.definition(view.mapId, view.painting);
      const assembled = assemble(this.source, definition, this.owners(view), (fraction) => this.onProgress?.(fraction));
      this.volume = { key, levels: [assembled.volume!], depth: assembled.depth! };
    }
    const levels = this.volume.levels;
    if (!Number.isInteger(number) || number < 0 ||
      number >= levelCount(levels[0].xSize, levels[0].ySize, levels[0].samples)) {
      throw new Error(`This view's volume has no detail level ${number}.`);
    }
    while (levels.length <= number) {
      levels.push(reduce(levels[levels.length - 1]));
    }
    return levels[number];
  }
}
