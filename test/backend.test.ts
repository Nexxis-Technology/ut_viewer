// The file backend: the answers the user interface is drawn from.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { FileBackend } from "../src/backend/fileBackend.ts";
import { INVALID, NO_COUPLING, NO_WAVEFORMS, OUT_OF_RANGE, VALID } from "../src/core/layout.ts";
import type { DatasetSource, FrameTable, HitTable, MapDefinition, SegmentConfig } from "../src/core/layout.ts";
import type { View } from "../src/api/types.ts";

const REFERENCE = path.join(import.meta.dirname, "reference");

function digest(...arrays: ArrayBufferView[]): string {
  const sha = createHash("sha256");
  for (const array of arrays) {
    sha.update(new Uint8Array(array.buffer, array.byteOffset, array.byteLength));
  }
  return sha.digest("hex");
}

function expected(name: string) {
  return JSON.parse(fs.readFileSync(path.join(REFERENCE, name, "expected.json"), "utf8"));
}

const PLATE: View = { mapId: "plate", painting: 0, valueMode: 0, policy: 0 };

test("a dataset is described as its file holds it", async () => {
  const backend = await FileBackend.open(path.join(REFERENCE, "plate", "plate.nde"));
  try {
    const description = backend.describe();
    assert.equal(description.form, "final");
    assert.equal(description.hasPublic, true);
    assert.equal(description.swmr, false);
    assert.equal(description.frames, 143);
    assert.equal(description.positionedFrames, 143);
    assert.equal(description.info.label, "Reference: plate");
    assert.equal(description.streams.length, 1);
    assert.equal(description.streams[0].deviceNode, "/ut/array_unit");
    assert.equal(description.streams[0].segments[0].rows, 143);
    assert.deepEqual(description.maps.map((map) => map.id), ["plate"]);
    assert.equal(description.maps[0].paintings[0].hits, 2002);
    assert.equal(description.labelledFrames, 1);
    assert.equal(description.firstStampNs, "1767225600000000000");
    assert.equal(BigInt(description.lastStampNs!) - BigInt(description.firstStampNs!), 142n * 20_000_000n);
  } finally {
    backend.close();
  }
});

test("a working file left by a killed writer is described as open", async () => {
  const backend = await FileBackend.open(path.join(REFERENCE, "crashed", "crashed.work.h5"));
  try {
    const description = backend.describe();
    assert.equal(description.form, "working");
    assert.equal(description.swmr, true);
    assert.equal(description.info.state, "open");
    assert.equal(description.hasPublic, false);
    assert.equal(description.frames, expected("crashed").frames);
  } finally {
    backend.close();
  }
});

test("blocks are pieces of the reference volume, at every level asked for", async () => {
  const backend = await FileBackend.open(path.join(REFERENCE, "plate", "plate.nde"));
  try {
    const reference = expected("plate").maps.plate.views["thickness/minimum"];
    const info = backend.getVolumeInfo(PLATE);
    assert.equal(info.available, true);
    assert.equal(info.filledCells, reference.filled);
    assert.deepEqual(info.levels.slice(0, 3).map((level) => [level.xSize, level.ySize, level.samples]),
      reference.levels.map((level: { shape: number[] }) => level.shape));
    assert.deepEqual(info.levels.at(-1), { xSize: 1, ySize: 1, samples: 1 });
    assert.equal(info.velocityMS, 5920);
    assert.equal(info.axis!.unit, "mm");

    const part = backend.getVolumeBlock(PLATE, 0, reference.block.x, reference.block.y);
    assert.equal(digest(part.values, part.filled), reference.block.digest);
    for (const [number, level] of reference.levels.entries()) {
      const whole = backend.getVolumeBlock(PLATE, number, [0, level.shape[0]], [0, level.shape[1]]);
      assert.equal(digest(whole.values, whole.filled), level.digest, `level ${number}`);
    }

    // A level fetched in pieces, as the 3D view fetches it, is the same level.
    const [xSize, ySize, samples] = reference.levels[0].shape as number[];
    const whole = backend.getVolumeBlock(PLATE, 0, [0, xSize], [0, ySize]);
    const pieces = new Uint8Array(xSize * ySize * samples);
    for (let x = 0; x < xSize; x += 7) {
      const piece = backend.getVolumeBlock(PLATE, 0, [x, Math.min(xSize, x + 7)], [0, ySize]);
      pieces.set(piece.values, x * ySize * samples);
    }
    assert.deepEqual(pieces, whole.values);
  } finally {
    backend.close();
  }
});

test("the repeats at a cell are all its hits, and one of them owns it", async () => {
  const backend = await FileBackend.open(path.join(REFERENCE, "plate", "plate.nde"));
  try {
    for (const policy of [0, 1, 2, 3]) {
      const view = { ...PLATE, policy };
      const cells = backend.getMap(view);
      let repeated = 0;
      for (let cell = 0; cell < cells.state.length; cell++) {
        const hits = backend.getFramesAt(view, cell);
        assert.deepEqual(hits.map((hit) => hit.hit), hits.map((hit) => hit.hit).sort((a, b) => a - b));
        assert.equal(hits.filter((hit) => [VALID, INVALID, OUT_OF_RANGE].includes(hit.state)).length, cells.count[cell]);
        const owners = hits.filter((hit) => hit.owner);
        assert.equal(owners.length, cells.ownerHit[cell] >= 0 ? 1 : 0);
        if (owners.length === 1) {
          assert.equal(owners[0].hit, cells.ownerHit[cell]);
          assert.equal(owners[0].frame, cells.ownerFrame[cell]);
          assert.equal(owners[0].beam, cells.ownerBeam[cell]);
        }
        repeated += hits.length > 1 ? 1 : 0;
      }
      assert.ok(repeated > 100, "the reference dataset has repeats");
    }
    // The second pass found more wall loss: the minimum keeps it, the first hit does not.
    const cell = 20 * 28 + 3;
    const minimum = backend.getFramesAt(PLATE, cell).find((hit) => hit.owner)!;
    const first = backend.getFramesAt({ ...PLATE, policy: 2 }, cell).find((hit) => hit.owner)!;
    assert.ok(minimum.frame > first.frame);
    assert.ok(minimum.thicknessMm < first.thicknessMm);
  } finally {
    backend.close();
  }
});

test("a frame comes with its waveforms in percent, its gates and its label", async () => {
  const backend = await FileBackend.open(path.join(REFERENCE, "plate", "plate.nde"));
  try {
    const frame = backend.getBScan(142);
    assert.equal(frame.label, "check");
    assert.equal(frame.triggerMode, 2);
    assert.equal(frame.scanMm, 30.4);
    assert.equal(frame.config.beams.length, 14);
    assert.equal(frame.waveforms!.length, 14 * 256);
    assert.ok(frame.waveforms!.every((percent) => percent >= -100.01 && percent <= 100.01));
    assert.ok(Math.max(...frame.waveforms!) > 50, "the back wall echo is there");
    assert.equal(frame.beamState.length, 14);
    assert.deepEqual(Object.keys(frame.gates), ["a"]);
    assert.equal(frame.gates.a.flags.length, 14);
    assert.equal(backend.getBScan(0).label, "");
    assert.throws(() => backend.getBScan(143), /no frame 143/);
    assert.throws(() => backend.getBScan(-1), /no frame/);
  } finally {
    backend.close();
  }
});

test("a view that does not exist is refused with the reason", async () => {
  const backend = await FileBackend.open(path.join(REFERENCE, "changes", "changes.nde"));
  try {
    const view: View = { mapId: "wall", painting: 1, valueMode: 0, policy: 3 };
    assert.throws(() => backend.getMap({ ...view, mapId: "nowhere" }), /no map 'nowhere'/);
    assert.throws(() => backend.getMap({ ...view, painting: 2 }), /no painting 2/);
    assert.throws(() => backend.getMap({ ...view, policy: 4 }), /not a policy/);
    assert.throws(() => backend.getMap({ ...view, valueMode: 3 }), /not a value mode/);
    assert.throws(() => backend.getVolumeBlock(view, 0, [0, 31], [0, 14]), /outside/);
    assert.throws(() => backend.getVolumeBlock(view, 40, [0, 1], [0, 1]), /no detail level 40/);
    assert.throws(() => backend.getFramesAt(view, 30 * 14), /no cell/);
    // The earlier painting keeps its hits and can still be viewed.
    assert.equal(backend.describe().maps[0].paintings.length, 2);
    const earlier = backend.getMap({ ...view, painting: 0 });
    assert.equal(earlier.ownerHit.filter((hit) => hit >= 0).length, 12 * 14);
  } finally {
    backend.close();
  }
});

// -- datasets no reference file holds -------------------------------------------------------------
/** A dataset in memory: one stream of one-beam frames at scan 0, 1, 2..., one map of one row. */
function memoryDataset(encoding: "none" | "int16", flags: number[], states: number[]): DatasetSource {
  const count = flags.length;
  const samples = 4;
  const config: SegmentConfig = {
    first_frame: 0, scan_type: 3, sample_type: 1, encoding, scale: 100 / 32767, offset: 0,
    ...(encoding === "none" ? {} : { sample_axis: { unit: "mm", size: samples, origin: 0, spacing: 1 } }),
    beams: [{ first_element: 0, element_count: 1, angle_deg: 0, apex_x_mm: 0, apex_z_mm: 0 }],
    gates: [],
  };
  const definition: MapDefinition = {
    id: "row", label: "Row", value_mode: 0, policy: 0, x_origin_mm: 0, x_spacing_mm: 1, x_size: count,
    y_origin_mm: 0, y_spacing_mm: 1, y_size: 1, sources: [], first_frame: 0,
  };
  const frames: FrameTable = {
    count,
    stampNs: BigInt64Array.from(flags, (_, frame) => BigInt(frame)),
    stream: new Uint16Array(count), segment: new Uint16Array(count),
    row: Uint32Array.from(flags, (_, frame) => frame),
    sequence: new BigUint64Array(count), flags: Uint8Array.from(flags),
    scanMm: Float64Array.from(flags, (_, frame) => frame), indexMm: new Float64Array(count),
    scanCount: new Int32Array(count), indexCount: new Int32Array(count), triggerMode: new Uint8Array(count),
  };
  const hits: HitTable = {
    count,
    frame: Uint32Array.from(flags, (_, frame) => frame), beam: new Uint16Array(count),
    cell: Uint32Array.from(flags, (_, frame) => frame), state: Uint8Array.from(states),
    thicknessMm: new Float32Array(count).fill(10), amplitude: new Float32Array(count).fill(50),
    tofS: new Float32Array(count).fill(3e-6),
  };
  return {
    path: "(memory)", formatVersion: "1.0", datasetId: "", created: "", swmr: false, hasPublic: false,
    frameCount: count,
    info: { form: "working", state: "closed", label: "", kept: false, closed: null },
    frames: () => frames,
    labels: () => new Map(),
    streamCount: () => 1,
    stream: () => ({ deviceNode: "/ut/gauge", probeId: "probe_1", topic: "" }),
    segmentCount: () => 1,
    segmentRows: () => count,
    config: () => config,
    waveforms: (_stream, _segment, first, rows) =>
      Int16Array.from({ length: rows * samples }, (_, n) => ((first + Math.floor(n / samples)) + 1) * 1000),
    segmentRow: () => ({ beamState: Uint8Array.of(VALID), thicknessMm: Float64Array.of(10), saturated: Uint8Array.of(0),
      temperatureC: NaN, gates: {} }),
    mapIds: () => ["row"],
    paintingCount: () => 1,
    definition: () => definition,
    hits: () => hits,
    close: () => undefined,
  };
}

const ROW: View = { mapId: "row", painting: 0, valueMode: 0, policy: 0 };

test("a dataset of gate results alone has a map and no volume", () => {
  const backend = FileBackend.over(memoryDataset("none", [1, 1, 0], [VALID, VALID, VALID]));
  assert.equal(backend.describe().positionedFrames, 2);
  assert.equal(backend.getMap(ROW).state.filter((state) => state === VALID).length, 3);
  const info = backend.getVolumeInfo(ROW);
  assert.equal(info.available, false);
  assert.deepEqual(info.levels, []);
  assert.throws(() => backend.getVolumeBlock(ROW, 0, [0, 1], [0, 1]), /no volume/);
  assert.equal(backend.getBScan(1).waveforms, null);
  assert.equal(backend.getFramesAt(ROW, 1).length, 1);
});

test("a cell is empty when its owner's waveforms did not arrive, or it has no owner", () => {
  // Frame 1's B-scan did not arrive; frame 2 had no coupling, so its cell has no owner.
  const backend = FileBackend.over(memoryDataset("int16", [1, 1 | NO_WAVEFORMS, 1, 1],
    [VALID, VALID, NO_COUPLING, VALID]));
  const info = backend.getVolumeInfo(ROW);
  assert.equal(info.available, true);
  assert.equal(info.filledCells, 2);
  const whole = backend.getVolumeBlock(ROW, 0, [0, 4], [0, 1]);
  assert.deepEqual([...whole.filled], [1, 0, 0, 1]);
  // 1000 and 4000 counts of 32767 are 3.05 % and 12.2 %: 8 and 31 of 255.
  assert.deepEqual([...whole.values], [8, 8, 8, 8, 0, 0, 0, 0, 0, 0, 0, 0, 31, 31, 31, 31]);
  assert.equal(backend.getBScan(1).waveforms, null);
  assert.equal(backend.getBScan(0).waveforms!.length, 4);
  const coarser = backend.getVolumeBlock(ROW, 1, [0, 2], [0, 1]);
  assert.deepEqual([...coarser.filled], [1, 1]);
  assert.deepEqual([...coarser.values], [8, 8, 31, 31]);
});
