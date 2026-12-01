// A dataset file read with h5wasm (HDF5 compiled to WebAssembly), straight from disk and without
// loading it into memory. Node only: it runs in the viewer's backend worker and in the tests.

import fs from "node:fs";
import h5wasm from "h5wasm/node";
import type { Dataset, File as H5File, Group } from "h5wasm/node";

import { FORMAT_MAJOR, ROOT } from "./layout.ts";
import type { DatasetInfo, DatasetSource, FrameTable, GateRow, HitTable, MapDefinition, SegmentConfig, SegmentRow,
  Waveforms } from "./layout.ts";

type Numbers = Uint8Array | Uint16Array | Uint32Array | Int32Array | Float32Array | Float64Array;

/** Why a file could not be opened as a UT dataset; its message is written for the user. */
export class DatasetError extends Error {}

export async function openDataset(path: string): Promise<DatasetSource> {
  await h5wasm.ready;
  return new H5Source(path);
}

class H5Source implements DatasetSource {
  readonly path: string;
  readonly formatVersion: string;
  readonly datasetId: string;
  readonly created: string;
  readonly info: DatasetInfo;
  readonly swmr: boolean;
  readonly hasPublic: boolean;
  readonly frameCount: number;

  private readonly file: H5File;
  private readonly labelCount: number;
  private readonly hitCounts = new Map<string, number>();
  private readonly segmentCounts = new Map<string, number>();
  private readonly configs = new Map<string, SegmentConfig>();
  private readonly definitions = new Map<string, MapDefinition>();
  private readonly hitTables = new Map<string, HitTable>();
  private frameTable: FrameTable | null = null;

  constructor(path: string) {
    this.path = path;
    if (!fs.existsSync(path)) {
      throw new DatasetError(`${path} does not exist.`);
    }
    // A final file opens normally. A working file whose writer still has it, or was killed, is
    // refused by a plain open and must be opened in SWMR read mode (section 1).
    let file = tryOpen(path, "r");
    this.swmr = file === null;
    file ??= tryOpen(path, "Sr");
    if (file === null) {
      throw new DatasetError(`${path} could not be opened: it is not an HDF5 file, or it is damaged.`);
    }
    this.file = file;
    try {
      const root = this.file.get(ROOT);
      if (root === null || !("keys" in root)) {
        throw new DatasetError(`${path} has no ${ROOT} group: it is not a UT dataset file.`);
      }
      this.formatVersion = String(root.attrs["format_version"]?.value ?? "");
      if (this.formatVersion.split(".")[0] !== String(FORMAT_MAJOR)) {
        throw new DatasetError(
          `${path} is format version '${this.formatVersion}'; this viewer reads ${FORMAT_MAJOR}.x.`);
      }
      this.datasetId = String(root.attrs["dataset_id"]?.value ?? "");
      this.created = String(root.attrs["created"]?.value ?? "");
      this.info = this.json<DatasetInfo>(`${ROOT}/info`);
      this.hasPublic = this.file.get("/Properties") !== null && this.file.get("/Public") !== null;
      // Counts in the reverse of the order they are committed (section 6), so that everything a
      // row refers to is there: hits, frames, labels, segments.
      for (const mapId of this.mapIds()) {
        for (let painting = 0; painting < this.paintingCount(mapId); painting++) {
          this.hitCounts.set(`${mapId}/${painting}`, this.count(`${paintingPath(mapId, painting)}/hits`));
        }
      }
      this.frameCount = this.count(`${ROOT}/frames`);
      this.labelCount = this.count(`${ROOT}/labels`);
      for (let stream = 0; stream < this.streamCount(); stream++) {
        for (let segment = 0; segment < this.segmentCount(stream); segment++) {
          this.segmentCounts.set(`${stream}/${segment}`, this.count(segmentPath(stream, segment)));
        }
      }
    } catch (error) {
      this.file.close();
      throw error;
    }
  }

  close(): void {
    this.file.close();
  }

  // -- frames ------------------------------------------------------------------------------------
  frames(): FrameTable {
    if (this.frameTable === null) {
      const table = `${ROOT}/frames`;
      const count = this.frameCount;
      this.frameTable = {
        count,
        stampNs: this.column(table, "stamp_ns", count) as unknown as BigInt64Array,
        stream: this.column(table, "stream", count) as Uint16Array,
        segment: this.column(table, "segment", count) as Uint16Array,
        row: this.column(table, "row", count) as Uint32Array,
        sequence: this.column(table, "sequence", count) as unknown as BigUint64Array,
        flags: this.column(table, "flags", count) as Uint8Array,
        scanMm: this.column(table, "scan_mm", count) as Float64Array,
        indexMm: this.column(table, "index_mm", count) as Float64Array,
        scanCount: this.column(table, "scan_count", count) as Int32Array,
        indexCount: this.column(table, "index_count", count) as Int32Array,
        triggerMode: this.column(table, "trigger_mode", count) as Uint8Array,
      };
    }
    return this.frameTable;
  }

  labels(): Map<number, string> {
    const labels = new Map<number, string>();
    if (this.labelCount === 0) {
      return labels;
    }
    const frames = this.column(`${ROOT}/labels`, "frame", this.labelCount) as Uint32Array;
    const texts = this.dataset(`${ROOT}/labels/text`).slice([[0, this.labelCount]]) as unknown as string[];
    for (let row = 0; row < this.labelCount; row++) {
      labels.set(frames[row], String(texts[row]).replace(/\0+$/, ""));
    }
    return labels;
  }

  // -- streams -----------------------------------------------------------------------------------
  streamCount(): number {
    return this.group(`${ROOT}/streams`).keys().length;
  }

  stream(stream: number): { deviceNode: string; probeId: string; topic: string } {
    const attrs = this.group(streamPath(stream)).attrs;
    return {
      deviceNode: String(attrs["device_node"]?.value ?? ""),
      probeId: String(attrs["probe_id"]?.value ?? ""),
      topic: String(attrs["topic"]?.value ?? ""),
    };
  }

  segmentCount(stream: number): number {
    return this.group(`${streamPath(stream)}/segments`).keys().length;
  }

  segmentRows(stream: number, segment: number): number {
    return this.segmentCounts.get(`${stream}/${segment}`) ?? 0;
  }

  config(stream: number, segment: number): SegmentConfig {
    const key = `${stream}/${segment}`;
    let config = this.configs.get(key);
    if (config === undefined) {
      config = this.json<SegmentConfig>(`${segmentPath(stream, segment)}/config`);
      this.configs.set(key, config);
    }
    return config;
  }

  waveforms(stream: number, segment: number, first: number, count: number): Waveforms {
    const rows = this.segmentRows(stream, segment);
    if (first < 0 || count < 1 || first + count > rows) {
      throw new Error(`rows ${first}..${first + count - 1} are outside segment ${stream}/${segment} of ${rows} rows`);
    }
    return this.dataset(`${segmentPath(stream, segment)}/waveforms`)
      .slice([[first, first + count], [], []]) as Waveforms;
  }

  segmentRow(stream: number, segment: number, row: number): SegmentRow {
    const rows = this.segmentRows(stream, segment);
    if (row < 0 || row >= rows) {
      throw new Error(`row ${row} is outside segment ${stream}/${segment} of ${rows} rows`);
    }
    const path = segmentPath(stream, segment);
    const beamRow = (name: string) => this.dataset(`${path}/${name}`).slice([[row, row + 1], []]) as Numbers;
    const gates: Record<string, GateRow> = {};
    for (const gate of this.config(stream, segment).gates) {
      const column = (name: string) => beamRow(`gates/${gate.id}/${name}`);
      gates[gate.id] = {
        flags: column("flags") as Uint8Array,
        tofS: column("tof_s") as Float64Array,
        position: column("position") as Float64Array,
        amplitude: column("amplitude") as Float32Array,
        windowStart: column("window_start") as Float64Array,
        windowEnd: column("window_end") as Float64Array,
      };
    }
    const temperature = this.dataset(`${path}/temperature_c`).slice([[row, row + 1]]) as Float32Array;
    return {
      beamState: beamRow("beam_state") as Uint8Array,
      thicknessMm: beamRow("thickness_mm") as Float64Array,
      saturated: beamRow("saturated") as Uint8Array,
      temperatureC: temperature[0],
      gates,
    };
  }

  // -- maps --------------------------------------------------------------------------------------
  mapIds(): string[] {
    return this.group(`${ROOT}/maps`).keys().sort();
  }

  paintingCount(mapId: string): number {
    return this.group(`${ROOT}/maps/${mapId}/paintings`).keys().length;
  }

  definition(mapId: string, painting: number): MapDefinition {
    const key = `${mapId}/${painting}`;
    let definition = this.definitions.get(key);
    if (definition === undefined) {
      definition = this.json<MapDefinition>(`${paintingPath(mapId, painting)}/definition`);
      this.definitions.set(key, definition);
    }
    return definition;
  }

  hits(mapId: string, painting: number): HitTable {
    const key = `${mapId}/${painting}`;
    let hits = this.hitTables.get(key);
    if (hits === undefined) {
      const table = `${paintingPath(mapId, painting)}/hits`;
      const count = this.hitCounts.get(key);
      if (count === undefined) {
        throw new Error(`map '${mapId}' has no painting ${painting}`);
      }
      hits = {
        count,
        frame: this.column(table, "frame", count) as Uint32Array,
        beam: this.column(table, "beam", count) as Uint16Array,
        cell: this.column(table, "cell", count) as Uint32Array,
        state: this.column(table, "state", count) as Uint8Array,
        thicknessMm: this.column(table, "thickness_mm", count) as Float32Array,
        amplitude: this.column(table, "amplitude", count) as Float32Array,
        tofS: this.column(table, "tof_s", count) as Float32Array,
      };
      this.hitTables.set(key, hits);
    }
    return hits;
  }

  // -- HDF5 --------------------------------------------------------------------------------------
  private group(path: string): Group {
    const entity = this.file.get(path);
    if (entity === null || !("keys" in entity)) {
      throw new DatasetError(`${this.path} has no group ${path}.`);
    }
    return entity as Group;
  }

  private dataset(path: string): Dataset {
    const entity = this.file.get(path);
    if (entity === null || !("slice" in entity)) {
      throw new DatasetError(`${this.path} has no dataset ${path}.`);
    }
    return entity as Dataset;
  }

  private json<T>(path: string): T {
    const value = this.dataset(path).value;
    return JSON.parse(String(Array.isArray(value) ? value[0] : value)) as T;
  }

  private count(table: string): number {
    const value = this.dataset(`${table}/count`).value as unknown as BigUint64Array;
    return Number(value[0]);
  }

  /** The first `count` rows of a one-dimensional column. */
  private column(table: string, name: string, count: number): Numbers {
    const dataset = this.dataset(`${table}/${name}`);
    if (count === 0) {
      // An empty selection: an empty array of the column's type.
      return (dataset.slice([[0, 0]]) ?? new Uint8Array(0)) as Numbers;
    }
    return dataset.slice([[0, count]]) as Numbers;
  }
}

function tryOpen(path: string, mode: "r" | "Sr"): H5File | null {
  try {
    const file = new h5wasm.File(path, mode);
    // A refused open leaves a file object without a valid id.
    if ((file as unknown as { file_id: bigint }).file_id < 0n) {
      return null;
    }
    return file;
  } catch {
    return null;
  }
}

function streamPath(stream: number): string {
  return `${ROOT}/streams/${stream}`;
}

function segmentPath(stream: number, segment: number): string {
  return `${ROOT}/streams/${stream}/segments/${segment}`;
}

function paintingPath(mapId: string, painting: number): string {
  return `${ROOT}/maps/${mapId}/paintings/${painting}`;
}
