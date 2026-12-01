// The names, types and constants of the UT dataset file format (ncros2_ut_dataset's
// docs/dataset_format.md, version 1.0). No HDF5 and no Electron here: everything in src/core runs
// under plain Node, where the conformance tests run it.

export const FORMAT_MAJOR = 1;
export const ROOT = "/Private/ncros2";

// UtMeasurementState
export const UNKNOWN = 0;
export const VALID = 1;
export const NO_COUPLING = 2;
export const INVALID = 3;
export const OUT_OF_RANGE = 4;
export const ZERO_REQUIRED = 5;
export const NOT_MEASURED = 6;
export const STATE_NAMES = ["unknown", "valid", "no coupling", "invalid", "out of range", "zero required",
  "not measured"];

// UtCScan.VALUE_MODE_* and UtMapDefinition.POLICY_*
export const THICKNESS = 0;
export const AMPLITUDE = 1;
export const TOF = 2;
export const VALUE_MODE_NAMES = ["thickness", "amplitude", "tof"];
export const MINIMUM = 0;
export const LATEST = 1;
export const FIRST = 2;
export const MAXIMUM = 3;
export const POLICY_NAMES = ["minimum", "latest", "first", "maximum"];

// frames.flags
export const HAS_POSITION = 1;
export const HAS_SCAN_COUNT = 2;
export const HAS_INDEX_COUNT = 4;
export const NO_WAVEFORMS = 8;
// gates/<id>/flags
export const TRIGGERED = 1;
export const TOF_VALID = 2;
export const OVER_THRESHOLD = 4;

export const TRIGGER_MODE_NAMES = ["continuous", "distance", "command", "timer"];

export type Encoding = "none" | "int8" | "int16" | "float32";

export interface SampleAxis {
  unit: string;
  size: number;
  origin: number;
  spacing: number;
}

export interface BeamConfig {
  first_element: number;
  element_count: number;
  angle_deg: number;
  apex_x_mm: number;
  apex_z_mm: number;
}

export interface GateConfig {
  id: string;
  label: string;
  start: number;
  end: number;
}

/** A segment's `config` (section 3.4). Unknown keys are allowed and ignored. */
export interface SegmentConfig {
  first_frame: number;
  scan_type: number;
  sample_type: number;
  encoding: Encoding;
  scale: number;
  offset: number;
  sample_axis?: SampleAxis;
  beams: BeamConfig[];
  gates: GateConfig[];
  probe?: { label?: string; element_count?: number; pitch_mm?: number; elevation_mm?: number; frequency_hz?: number };
  acquisition?: { velocity_m_s?: number; digitizing_hz?: number; gain_db?: number; rate_hz?: number };
  settings?: Record<string, unknown>;
}

/** A painting's `definition` (section 3.6). */
export interface MapDefinition {
  id: string;
  label: string;
  value_mode: number;
  policy: number;
  x_origin_mm: number;
  x_spacing_mm: number;
  x_size: number;
  y_origin_mm: number;
  y_spacing_mm: number;
  y_size: number;
  sources: string[];
  first_frame: number;
}

/** The `info` document (section 3.1). */
export interface DatasetInfo {
  form: "working" | "final";
  state: "open" | "closed";
  label: string;
  kept: boolean;
  closed: string | null;
  software?: { name?: string; version?: string };
  surface_frame?: string;
  devices?: Array<{
    node: string;
    display_name?: string;
    manufacturer?: string;
    model?: string;
    serial_number?: string;
  }>;
}

/** The `frames` table (section 3.2), trimmed to its committed rows. */
export interface FrameTable {
  count: number;
  stampNs: BigInt64Array;
  stream: Uint16Array;
  segment: Uint16Array;
  row: Uint32Array;
  sequence: BigUint64Array;
  flags: Uint8Array;
  scanMm: Float64Array;
  indexMm: Float64Array;
  scanCount: Int32Array;
  indexCount: Int32Array;
  triggerMode: Uint8Array;
}

/** A painting's `hits` table (section 3.7), trimmed to its committed rows. */
export interface HitTable {
  count: number;
  frame: Uint32Array;
  beam: Uint16Array;
  cell: Uint32Array;
  state: Uint8Array;
  thicknessMm: Float32Array;
  amplitude: Float32Array;
  tofS: Float32Array;
}

export type Waveforms = Int8Array | Int16Array | Float32Array;

/** One beam's result in one gate (section 3.5). */
export interface GateRow {
  flags: Uint8Array;
  tofS: Float64Array;
  position: Float64Array;
  amplitude: Float32Array;
  windowStart: Float64Array;
  windowEnd: Float64Array;
}

/** One row of a segment's frame tables, all but its waveforms. */
export interface SegmentRow {
  beamState: Uint8Array;
  thicknessMm: Float64Array;
  saturated: Uint8Array;
  temperatureC: number;
  gates: Record<string, GateRow>;
}

/**
 * A dataset file open for reading, as the view logic needs it. Every table is trimmed to its
 * committed count (section 2, tables).
 */
export interface DatasetSource {
  readonly path: string;
  readonly formatVersion: string;
  readonly datasetId: string;
  readonly created: string;
  readonly info: DatasetInfo;
  /** True when the file could only be opened in SWMR read mode: its writer still has it, or was killed. */
  readonly swmr: boolean;
  /** True when the file has a public NDE part. */
  readonly hasPublic: boolean;
  readonly frameCount: number;

  frames(): FrameTable;
  /** The labelled frames: frame number to text. */
  labels(): Map<number, string>;

  streamCount(): number;
  stream(stream: number): { deviceNode: string; probeId: string; topic: string };
  segmentCount(stream: number): number;
  segmentRows(stream: number, segment: number): number;
  config(stream: number, segment: number): SegmentConfig;
  /** Rows `first` to `first + count - 1` of a segment's waveforms, flat: [count, beams, samples]. */
  waveforms(stream: number, segment: number, first: number, count: number): Waveforms;
  segmentRow(stream: number, segment: number, row: number): SegmentRow;

  mapIds(): string[];
  paintingCount(mapId: string): number;
  definition(mapId: string, painting: number): MapDefinition;
  hits(mapId: string, painting: number): HitTable;

  close(): void;
}

/** Round to the nearest integer, halves away from zero (C's lround). */
export function roundHalfAway(value: number): number {
  return Math.floor(Math.abs(value) + 0.5) * (value >= 0 ? 1 : -1);
}

/** The flat index of the cell a surface point lands in, or -1 outside the grid. */
export function cellOf(definition: MapDefinition, xMm: number, yMm: number): number {
  if (!definition.x_spacing_mm || !definition.y_spacing_mm) {
    return -1;
  }
  const i = roundHalfAway((xMm - definition.x_origin_mm) / definition.x_spacing_mm);
  const j = roundHalfAway((yMm - definition.y_origin_mm) / definition.y_spacing_mm);
  if (i < 0 || i >= definition.x_size || j < 0 || j >= definition.y_size) {
    return -1;
  }
  return i * definition.y_size + j;
}
