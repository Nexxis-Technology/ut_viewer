// The viewer's one data interface. Everything the user interface shows comes through it, so that a
// dataset file opened directly (the file backend) and, later, a live scan followed through the UT
// node's query API (/ut_node/datasets/...) are the same to the views. Its calls mirror that API's
// services: describe, get_map, get_volume_info, get_volume_block, get_b_scan, get_frames_at.

import type { DatasetInfo, MapDefinition, SampleAxis, SegmentConfig } from "../core/layout.ts";

/** The parameters that define one C-scan or volume (the glossary's "view"). */
export interface View {
  mapId: string;
  painting: number;
  valueMode: number;
  policy: number;
}

export interface StreamDescription {
  deviceNode: string;
  probeId: string;
  topic: string;
  segments: Array<{ config: SegmentConfig; rows: number }>;
}

export interface MapDescription {
  id: string;
  /** One per painting, in order; the map's current painting is the last. */
  paintings: Array<{ definition: MapDefinition; hits: number }>;
}

export interface DatasetDescription {
  /** True when the dataset is followed through the UT node and may grow; false for a file opened directly. */
  live: boolean;
  /** Counts the changes of structure (a stream, segment or painting added, a map's definition changed). */
  structureRevision: number;
  /** Where the dataset comes from: its file's path (on the UT node's machine, in live mode). */
  path: string;
  /** "working" (.work.h5), "final" (.nde or .final.h5). */
  form: "working" | "final";
  /** True when the file has a public NDE part. */
  hasPublic: boolean;
  /** True when the file had to be opened in SWMR read mode: its writer has it, or was killed. */
  swmr: boolean;
  formatVersion: string;
  datasetId: string;
  created: string;
  info: DatasetInfo;
  /** The dataset's frame count, which is its revision. */
  frames: number;
  /** How many of its frames have a position. A frame without one is stored, and painted into no map. */
  positionedFrames: number;
  /** The first and last frame timestamps, nanoseconds since the Unix epoch, as decimal text. */
  firstStampNs: string | null;
  lastStampNs: string | null;
  streams: StreamDescription[];
  maps: MapDescription[];
  labelledFrames: number;
}

/** A painting's cells under a view, flat: cell = i * ySize + j. */
export interface MapCells {
  view: View;
  /** The frames this answer reflects. */
  revision: number;
  definition: MapDefinition;
  thicknessMm: Float32Array;
  amplitude: Float32Array;
  tofS: Float32Array;
  state: Uint8Array;
  /** How many hits with a measurement each cell has had. */
  count: Uint32Array;
  /**
   * Where the probe has been, per cell: bit 0 a beam landed in it, bit 1 the probe passed over it
   * between two frames. A cell with either whose state is unknown was missed (core/coverage.ts).
   */
  coverage: Uint8Array;
  /** The row in the painting's hits of each cell's owner, -1 for none. */
  ownerHit: Int32Array;
  ownerFrame: Int32Array;
  ownerBeam: Int32Array;
}

/** The cells hit since a revision, with what each shows now; the arrays are parallel to `cells`. */
export interface MapChanges {
  view: View;
  revision: number;
  structureRevision: number;
  cells: Uint32Array;
  thicknessMm: Float32Array;
  amplitude: Float32Array;
  tofS: Float32Array;
  state: Uint8Array;
  count: Uint32Array;
  coverage: Uint8Array;
  ownerHit: Int32Array;
  ownerFrame: Int32Array;
  ownerBeam: Int32Array;
}

/** Where a probe is now, as the UT node places it: one for each frame of each stream it follows. */
export interface ProbePosition {
  deviceNode: string;
  probeId: string;
  stampNs: string;
  hasPosition: boolean;
  scanMm: number;
  indexMm: number;
  /** The probe's footprint across the travel: its first and last beam. */
  indexLowMm: number;
  indexHighMm: number;
  /** Along the scan axis, signed; zero when it is not known. */
  speedMmS: number;
  /** The stream's frames per second, smoothed. */
  frameRateHz: number;
  accepted: boolean;
}

export interface LevelSize {
  xSize: number;
  ySize: number;
  samples: number;
}

export interface VolumeInfo {
  view: View;
  revision: number;
  /** False when no cell of the view has a waveform: there is no volume. */
  available: boolean;
  /** The sample (depth) axis of level 0. */
  axis: SampleAxis | null;
  /** The stream and segment whose sample axis that is. */
  depthStream: number;
  depthSegment: number;
  /** The sound velocity of that segment, when the dataset holds it. */
  velocityMS: number | null;
  filledCells: number;
  /** The size of every detail level, level 0 first. */
  levels: LevelSize[];
}

/** A rectangular piece of one detail level of a volume, with all of its depth. */
export interface VolumeBlock {
  level: number;
  xRange: [number, number];
  yRange: [number, number];
  samples: number;
  /** Rectified amplitudes, 255 = 100 % of full scale: [x, y, samples], the sample index fastest. */
  values: Uint8Array;
  /** [x, y]: 1 where the cell has an A-scan. */
  filled: Uint8Array;
  /** The stream and segment whose sample axis the volume lay on when the block was cut. */
  depthStream: number;
  depthSegment: number;
}

/** One accepted frame: what get_b_scan answers. */
export interface FrameData {
  frame: number;
  stampNs: string;
  stream: number;
  segment: number;
  row: number;
  flags: number;
  scanMm: number;
  indexMm: number;
  scanCount: number;
  indexCount: number;
  triggerMode: number;
  label: string;
  deviceNode: string;
  probeId: string;
  config: SegmentConfig;
  beamState: Uint8Array;
  thicknessMm: Float64Array;
  saturated: Uint8Array;
  temperatureC: number;
  gates: Record<string, {
    flags: Uint8Array;
    tofS: Float64Array;
    position: Float64Array;
    amplitude: Float32Array;
    windowStart: Float64Array;
    windowEnd: Float64Array;
  }>;
  /** The A-scans in percent of full scale, [beams, samples]; null when the frame has none. */
  waveforms: Float32Array | null;
}

/** One hit at a cell: a repeat. */
export interface HitAtCell {
  /** Its row in the painting's hits. */
  hit: number;
  frame: number;
  beam: number;
  state: number;
  thicknessMm: number;
  amplitude: number;
  tofS: number;
  stampNs: string;
  stream: number;
  /** True for the hit that owns the cell under the view. */
  owner: boolean;
}

export interface DataBackend {
  describe(): Promise<DatasetDescription>;
  getMap(view: View): Promise<MapCells>;
  /** The cells hit by the frames from `sinceRevision` on. A file opened directly never has any. */
  getChanges(view: View, sinceRevision: number): Promise<MapChanges>;
  getVolumeInfo(view: View): Promise<VolumeInfo>;
  getVolumeBlock(view: View, level: number, xRange: [number, number], yRange: [number, number]): Promise<VolumeBlock>;
  getBScan(frame: number): Promise<FrameData>;
  getFramesAt(view: View, cell: number): Promise<HitAtCell[]>;
}

export type BackendMethod = keyof DataBackend;

/** What the page can ask of the application around it (preload.ts). */
export interface ViewerHost {
  /** Ask the user for a dataset file and open it; null when they cancelled. */
  openDialog(): Promise<DatasetDescription | null>;
  /** Open a dataset file by path. Rejects, with a message for the user, when it cannot be opened. */
  openPath(path: string): Promise<DatasetDescription>;
  /**
   * Connect to a UT node's viewer bridge (ws://host:port) and follow the dataset it is writing. Gives
   * that dataset, or null when the node has none open yet. Rejects when the bridge cannot be reached.
   */
  connect(url: string): Promise<DatasetDescription | null>;
  /** The path of a file dropped on the window. */
  pathOfFile(file: File): string;
  /** Call the backend of the open dataset. */
  call<M extends BackendMethod>(method: M, ...args: Parameters<DataBackend[M]>): ReturnType<DataBackend[M]>;
  /** The application asks the page to do something (a menu item, a file named on the command line). */
  onCommand(listener: (command: HostCommand) => void): void;
  /** The page is ready for commands. */
  ready(): void;
  /** For the automated check: write a picture of the window and a report beside it, then leave. */
  capture(path: string, report: unknown, press?: { x: number; y: number }): Promise<void>;
}

/** The dataset a UT node is writing, as its datasets/current topic says it. */
export interface LiveSummary {
  id: string;
  path: string;
  revision: number;
  structureRevision: number;
}

export type HostCommand =
  | { kind: "connected"; url: string; description: DatasetDescription | null }
  | { kind: "current"; summary: LiveSummary | null }
  | { kind: "position"; position: ProbePosition }
  | { kind: "disconnected"; why: string }
  | { kind: "opened"; description: DatasetDescription }
  | { kind: "failed"; message: string }
  | { kind: "reload" }
  | { kind: "open" }
  | { kind: "progress"; fraction: number }
  | { kind: "check"; picture: string; settings: Record<string, string> };
