// The live backend: the viewer's data interface answered by a UT node, through the WebSocket
// bridge its launch file starts (viewer_bridge:=true). The calls are the node's dataset queries
// (/ut_node/datasets/...), one to one; the node does the view logic, with the same results as
// src/core gives from a file. What is followed is the dataset the node is writing.

import type { DatasetDescription, FrameData, HitAtCell, LiveSummary, MapCells, MapChanges, ProbePosition, View,
  VolumeBlock, VolumeInfo } from "../api/types.ts";
import type { DatasetInfo, MapDefinition, SegmentConfig } from "../core/layout.ts";
import { BridgeClient } from "./bridge.ts";

const NODE = "/ut_node/datasets";

type Message = Record<string, unknown>;
interface Stamp { sec: number; nanosec: number }

function nanoseconds(stamp: Stamp): string {
  return (BigInt(stamp.sec) * 1_000_000_000n + BigInt(stamp.nanosec)).toString();
}

function definitionOf(message: Message, firstFrame: number): MapDefinition {
  return {
    id: message.id as string,
    label: message.label as string,
    value_mode: message.value_mode as number,
    policy: message.policy as number,
    x_origin_mm: message.x_origin_mm as number,
    x_spacing_mm: message.x_spacing_mm as number,
    x_size: message.x_size as number,
    y_origin_mm: message.y_origin_mm as number,
    y_spacing_mm: message.y_spacing_mm as number,
    y_size: message.y_size as number,
    sources: message.sources as string[],
    first_frame: firstFrame,
  };
}

export class LiveBackend {
  /** Called when the node says its open dataset changed (null: none is open), and when the connection ends. */
  onCurrent: ((summary: LiveSummary | null) => void) | null = null;
  onDisconnected: ((why: string) => void) | null = null;
  /** Called with where a probe is, for every frame the node receives. */
  onPosition: ((position: ProbePosition) => void) | null = null;

  private readonly client = new BridgeClient();
  /** The dataset described last: the queries are about it, also once the node has moved on to another. */
  private datasetId = "";
  private current: LiveSummary | null | undefined;

  static async connect(url: string): Promise<LiveBackend> {
    const backend = new LiveBackend();
    await backend.client.connect(url);
    backend.client.onClose = (why) => backend.onDisconnected?.(why);
    backend.client.subscribe(`${NODE}/current`, (message) => {
      const said = message as Message;
      backend.current = said.id === "" ? null : {
        id: said.id as string, path: said.path as string, revision: Number(said.revision),
        structureRevision: Number(said.structure_revision),
      };
      backend.onCurrent?.(backend.current);
    });
    backend.client.subscribe("/ut_node/probe_positions", (message) => {
      const said = message as Message;
      backend.onPosition?.({
        deviceNode: said.device_node as string,
        probeId: said.probe_id as string,
        stampNs: nanoseconds((said.header as Message).stamp as Stamp),
        hasPosition: said.has_position as boolean,
        scanMm: said.scan_mm as number,
        indexMm: said.index_mm as number,
        indexLowMm: said.index_low_mm as number,
        indexHighMm: said.index_high_mm as number,
        speedMmS: said.speed_mm_s as number,
        frameRateHz: said.frame_rate_hz as number,
        accepted: said.accepted as boolean,
      });
    });
    return backend;
  }

  close(): void {
    this.client.close();
  }

  /** Waits, a moment at most, for the node to say whether it has a dataset open. */
  async whatIsOpen(): Promise<LiveSummary | null> {
    for (let waited = 0; this.current === undefined && waited < 3000; waited += 50) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return this.current ?? null;
  }

  /** The dataset the node is writing now; the queries are about that dataset from here on. */
  async describe(): Promise<DatasetDescription> {
    const answer = await this.ask("describe", { dataset_id: "" });
    const summary = answer.summary as Message;
    this.datasetId = summary.id as string;
    const frames = Number(summary.revision);
    return {
      live: true,
      structureRevision: Number(summary.structure_revision),
      path: summary.path as string,
      form: summary.final ? "final" : "working",
      hasPublic: false,
      swmr: false,
      formatVersion: answer.format_version as string,
      datasetId: this.datasetId,
      created: summary.created as string,
      info: JSON.parse(answer.info_json as string) as DatasetInfo,
      frames,
      positionedFrames: Number(answer.positioned_frames),
      firstStampNs: frames === 0 ? null : nanoseconds(answer.first_stamp as Stamp),
      lastStampNs: frames === 0 ? null : nanoseconds(answer.last_stamp as Stamp),
      streams: (answer.streams as Message[]).map((stream) => ({
        deviceNode: stream.device_node as string,
        probeId: stream.probe_id as string,
        topic: stream.topic as string,
        segments: (stream.segments as Message[]).map((segment) => ({
          config: JSON.parse(segment.config_json as string) as SegmentConfig, rows: segment.rows as number,
        })),
      })),
      maps: (answer.maps as Message[]).map((map) => ({
        id: map.id as string,
        paintings: (map.paintings as Message[]).map((painting) => ({
          definition: definitionOf(painting.definition as Message, painting.first_frame as number),
          hits: Number(painting.hits),
        })),
      })),
      labelledFrames: answer.labelled_frames as number,
    };
  }

  async getMap(view: View): Promise<MapCells> {
    const answer = await this.ask("get_map", { view: this.view(view) });
    return {
      view,
      revision: Number(answer.revision),
      definition: definitionOf(answer.definition as Message, 0),
      thicknessMm: answer.thickness_mm as Float32Array,
      amplitude: answer.amplitude as Float32Array,
      tofS: answer.tof_s as Float32Array,
      state: answer.state as Uint8Array,
      count: answer.count as Uint32Array,
      coverage: answer.coverage as Uint8Array,
      ownerHit: answer.owner_hit as Int32Array,
      ownerFrame: answer.owner_frame as Int32Array,
      ownerBeam: answer.owner_beam as Int32Array,
    };
  }

  async getChanges(view: View, sinceRevision: number): Promise<MapChanges> {
    const answer = await this.ask("get_changes", { view: this.view(view), since_revision: BigInt(sinceRevision) });
    return {
      view,
      revision: Number(answer.revision),
      structureRevision: Number(answer.structure_revision),
      cells: answer.cells as Uint32Array,
      thicknessMm: answer.thickness_mm as Float32Array,
      amplitude: answer.amplitude as Float32Array,
      tofS: answer.tof_s as Float32Array,
      state: answer.state as Uint8Array,
      count: answer.count as Uint32Array,
      coverage: answer.coverage as Uint8Array,
      ownerHit: answer.owner_hit as Int32Array,
      ownerFrame: answer.owner_frame as Int32Array,
      ownerBeam: answer.owner_beam as Int32Array,
    };
  }

  async getVolumeInfo(view: View): Promise<VolumeInfo> {
    const answer = await this.ask("get_volume_info", { view: this.view(view) });
    const xSizes = answer.level_x_size as Uint32Array;
    const ySizes = answer.level_y_size as Uint32Array;
    const samples = answer.level_samples as Uint32Array;
    return {
      view,
      revision: Number(answer.revision),
      available: answer.available as boolean,
      axis: answer.available ? {
        unit: answer.axis_unit as string, size: answer.axis_size as number, origin: answer.axis_origin as number,
        spacing: answer.axis_spacing as number,
      } : null,
      depthStream: answer.depth_stream as number,
      depthSegment: answer.depth_segment as number,
      velocityMS: answer.has_velocity ? answer.velocity_m_s as number : null,
      filledCells: answer.filled_cells as number,
      levels: [...xSizes].map((xSize, level) => ({ xSize, ySize: ySizes[level], samples: samples[level] })),
    };
  }

  async getVolumeBlock(view: View, level: number, xRange: [number, number], yRange: [number, number]):
    Promise<VolumeBlock> {
    const answer = await this.ask("get_volume_block", {
      view: this.view(view), level, x_start: xRange[0], x_end: xRange[1], y_start: yRange[0], y_end: yRange[1],
    });
    return {
      level, xRange, yRange,
      samples: answer.samples as number,
      values: answer.values as Uint8Array,
      filled: answer.filled as Uint8Array,
      depthStream: answer.depth_stream as number,
      depthSegment: answer.depth_segment as number,
    };
  }

  async getBScan(frame: number): Promise<FrameData> {
    const answer = await this.ask("get_b_scan", { dataset_id: this.datasetId, frame });
    const gates: FrameData["gates"] = {};
    for (const gate of answer.gates as Message[]) {
      gates[gate.id as string] = {
        flags: gate.flags as Uint8Array,
        tofS: gate.tof_s as Float64Array,
        position: gate.position as Float64Array,
        amplitude: gate.amplitude as Float32Array,
        windowStart: gate.window_start as Float64Array,
        windowEnd: gate.window_end as Float64Array,
      };
    }
    const waveforms = answer.waveforms as Float32Array;
    return {
      frame,
      stampNs: nanoseconds(answer.stamp as Stamp),
      stream: answer.stream as number,
      segment: answer.segment as number,
      row: answer.row as number,
      flags: answer.flags as number,
      scanMm: answer.scan_mm as number,
      indexMm: answer.index_mm as number,
      scanCount: answer.scan_count as number,
      indexCount: answer.index_count as number,
      triggerMode: answer.trigger_mode as number,
      label: answer.label as string,
      deviceNode: answer.device_node as string,
      probeId: answer.probe_id as string,
      config: JSON.parse(answer.config_json as string) as SegmentConfig,
      beamState: answer.beam_state as Uint8Array,
      thicknessMm: answer.thickness_mm as Float64Array,
      saturated: answer.saturated as Uint8Array,
      temperatureC: answer.temperature_c as number,
      gates,
      waveforms: waveforms.length === 0 ? null : waveforms,
    };
  }

  async getFramesAt(view: View, cell: number): Promise<HitAtCell[]> {
    const answer = await this.ask("get_frames_at", { view: this.view(view), cell });
    return (answer.hits as Message[]).map((hit) => ({
      hit: hit.hit as number,
      frame: hit.frame as number,
      beam: hit.beam as number,
      state: hit.state as number,
      thicknessMm: hit.thickness_mm as number,
      amplitude: hit.amplitude as number,
      tofS: hit.tof_s as number,
      stampNs: nanoseconds(hit.stamp as Stamp),
      stream: hit.stream as number,
      owner: hit.owner as boolean,
    }));
  }

  // -- asking ------------------------------------------------------------------------------------
  /** A view as the node takes it: of the dataset described, every part stated. */
  private view(view: View): Message {
    return {
      dataset_id: this.datasetId, map_id: view.mapId, painting: view.painting, value_mode: view.valueMode,
      policy: view.policy, from_stamp: { sec: 0, nanosec: 0 }, to_stamp: { sec: 0, nanosec: 0 },
    };
  }

  /** Calls a query; one the node refuses is thrown as its reason. */
  private async ask(query: string, request: Message): Promise<Message> {
    const answer = await this.client.call(`${NODE}/${query}`, request);
    if (!answer.success) {
      throw new Error(String(answer.message));
    }
    return answer;
  }
}
