// The view logic against the reference datasets of ncros2_ut_dataset: every digest in each
// expected.json (written by the format's Python reference implementation) must be reproduced.
// `npm run reference` rewrites the datasets; they need not change unless the format does.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { coverage, isMissed } from "../src/core/coverage.ts";
import { openDataset } from "../src/core/h5source.ts";
import { POLICY_NAMES, VALID, VALUE_MODE_NAMES } from "../src/core/layout.ts";
import { assemble, block, owners, reduce } from "../src/core/volume.ts";
import type { Volume } from "../src/core/volume.ts";

const REFERENCE = path.join(import.meta.dirname, "reference");

/** SHA-256 over arrays in order, each contributing its little-endian bytes (volume.py `digest`). */
function digest(...arrays: ArrayBufferView[]): string {
  const sha = createHash("sha256");
  for (const array of arrays) {
    sha.update(new Uint8Array(array.buffer, array.byteOffset, array.byteLength));
  }
  return sha.digest("hex");
}

interface ExpectedView {
  cells: string;
  owned: number;
  valid: number;
  filled: number;
  samples?: number;
  levels?: Array<{ shape: number[]; digest: string }>;
  block?: { level: number; x: [number, number]; y: [number, number]; digest: string };
}

interface Expected {
  format_version: string;
  state: string;
  frames: number;
  streams: number;
  segments: number[];
  labels: Record<string, string>;
  maps: Record<string, {
    paintings: number; painting: number; hits: number; x_size: number; y_size: number;
    coverage: { digest: string; hit: number; crossed: number; missed: number };
    views: Record<string, ExpectedView>;
  }>;
}

const FILES: Array<[string, string]> = [
  ["plate", "plate.nde"], ["plate", "plate.work.h5"],
  ["two_streams", "two_streams.nde"], ["two_streams", "two_streams.work.h5"],
  ["changes", "changes.nde"], ["changes", "changes.work.h5"],
  ["gaps", "gaps.nde"], ["gaps", "gaps.work.h5"],
  ["crashed", "crashed.work.h5"],
];

for (const [name, file] of FILES) {
  test(`${file} gives the reference results`, async () => {
    const expected = JSON.parse(fs.readFileSync(path.join(REFERENCE, name, "expected.json"), "utf8")) as Expected;
    const source = await openDataset(path.join(REFERENCE, name, file));
    try {
      assert.equal(source.formatVersion, expected.format_version);
      assert.equal(source.frameCount, expected.frames);
      assert.equal(source.streamCount(), expected.streams);
      assert.deepEqual([...Array(source.streamCount()).keys()].map((s) => source.segmentCount(s)), expected.segments);
      assert.deepEqual(Object.fromEntries([...source.labels()].map(([frame, text]) => [String(frame), text])),
        expected.labels);
      assert.equal(source.swmr, name === "crashed");
      assert.equal(source.hasPublic, file.endsWith(".nde"));
      // expected.json describes the final file; its working file differs only in these.
      if (!file.endsWith(".work.h5") || name === "crashed") {
        assert.equal(source.info.state, expected.state);
      }
      assert.deepEqual(source.mapIds(), Object.keys(expected.maps).sort());

      for (const [mapId, map] of Object.entries(expected.maps)) {
        assert.equal(source.paintingCount(mapId), map.paintings);
        const definition = source.definition(mapId, map.painting);
        const hits = source.hits(mapId, map.painting);
        assert.equal(hits.count, map.hits);
        const cellCount = definition.x_size * definition.y_size;
        const flags = coverage(source, mapId, map.painting);
        assert.equal(digest(flags), map.coverage.digest, `coverage of ${mapId}`);
        const state = owners(hits, source.frames(), cellCount, definition.value_mode, definition.policy).cells.state;
        assert.equal(flags.filter((flag, cell) => isMissed(flag, state[cell])).length, map.coverage.missed,
          `missed cells of ${mapId}`);
        for (const [valueMode, modeName] of VALUE_MODE_NAMES.entries()) {
          for (const [policy, policyName] of POLICY_NAMES.entries()) {
            const view = map.views[`${modeName}/${policyName}`];
            const where = `${mapId} ${modeName}/${policyName}`;
            const owned = owners(hits, source.frames(), cellCount, valueMode, policy);
            const cells = owned.cells;
            assert.equal(digest(cells.thicknessMm, cells.amplitude, cells.tofS, cells.state, cells.count,
              cells.ownerHit), view.cells, `cells of ${where}`);
            assert.equal(cells.ownerHit.filter((hit) => hit >= 0).length, view.owned, `owned of ${where}`);
            assert.equal(cells.state.filter((state) => state === VALID).length, view.valid, `valid of ${where}`);

            const assembled = assemble(source, definition, owned);
            assert.equal(assembled.filled.filter((flag) => flag === 1).length, view.filled, `filled of ${where}`);
            if (view.levels === undefined) {
              assert.equal(assembled.volume, null, `${where} has no volume`);
              continue;
            }
            assert.ok(assembled.volume, `${where} has a volume`);
            assert.equal(assembled.axis!.size, view.samples);
            let level: Volume = assembled.volume;
            for (const [number, expectedLevel] of view.levels.entries()) {
              assert.deepEqual([level.xSize, level.ySize, level.samples], expectedLevel.shape,
                `shape of level ${number} of ${where}`);
              assert.equal(digest(level.values, level.filled), expectedLevel.digest, `level ${number} of ${where}`);
              level = reduce(level);
            }
            const part = block(assembled.volume, view.block!.x, view.block!.y);
            assert.equal(digest(part.values, part.filled), view.block!.digest, `block of ${where}`);
          }
        }
      }
    } finally {
      source.close();
    }
  });
}
