// The material as a solid: one column per cell, closed, as deep as the cell's thickness.

import assert from "node:assert/strict";
import { test } from "node:test";

import { INVALID, UNKNOWN, VALID } from "../src/core/layout.ts";
import { HIT } from "../src/core/coverage.ts";
import { buildMaterial } from "../src/renderer/material.ts";
import type { MaterialInput, MaterialMesh } from "../src/renderer/material.ts";

const GREY: [number, number, number] = [96, 100, 110];
const PINK: [number, number, number] = [255, 43, 214];

/** A map of `xSize` by `ySize` cells, all valid, with the thicknesses given (cell = i * ySize + j). */
function map(xSize: number, ySize: number, thickness: number[], changes: Partial<MaterialInput> = {}): MaterialInput {
  return {
    xSize, ySize, thicknessMm: Float32Array.from(thickness), state: new Uint8Array(xSize * ySize).fill(VALID),
    coverage: new Uint8Array(xSize * ySize).fill(HIT), crop: { x0: 0, x1: xSize, y0: 0, y1: ySize }, showSurface: true,
    colourOf: (cell) => [cell, 0, 0], noValue: GREY, missed: PINK, maxColumns: 1000, ...changes,
  };
}

/** The volume the triangles enclose, positive when every face looks outwards. */
function enclosed(mesh: MaterialMesh): number {
  let sum = 0;
  const corner = (n: number) => [mesh.positions[n * 3], mesh.positions[n * 3 + 1], mesh.positions[n * 3 + 2]];
  for (let n = 0; n < mesh.indices.length; n += 3) {
    const [a, b, c] = [corner(mesh.indices[n]), corner(mesh.indices[n + 1]), corner(mesh.indices[n + 2])];
    sum += a[0] * (b[1] * c[2] - b[2] * c[1]) - a[1] * (b[0] * c[2] - b[2] * c[0]) + a[2] * (b[0] * c[1] - b[1] * c[0]);
  }
  return sum / 6;
}

/** Whether every triangle's winding agrees with the normal stored for it. */
function facesOutwards(mesh: MaterialMesh): boolean {
  for (let n = 0; n < mesh.indices.length; n += 3) {
    const [a, b, c] = [0, 1, 2].map((k) => mesh.indices[n + k] * 3);
    const p = mesh.positions;
    const u = [p[b] - p[a], p[b + 1] - p[a + 1], p[b + 2] - p[a + 2]];
    const v = [p[c] - p[a], p[c + 1] - p[a + 1], p[c + 2] - p[a + 2]];
    const cross = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
    const along = cross[0] * mesh.normals[a] + cross[1] * mesh.normals[a + 1] + cross[2] * mesh.normals[a + 2];
    if (!(along > 0)) {
      return false;
    }
  }
  return true;
}

test("one cell is a closed box as deep as its thickness", () => {
  const mesh = buildMaterial(map(1, 1, [8]));
  assert.equal(mesh.columns, 1);
  assert.equal(mesh.indices.length / 6, 6);  // top, bottom and four sides
  assert.equal(mesh.deepestMm, 8);
  assert.ok(Math.abs(enclosed(mesh) - 8) < 1e-6);
  assert.ok(facesOutwards(mesh));
  // It lies from the scan surface down.
  const depths = [...mesh.positions].filter((_, n) => n % 3 === 1);
  assert.equal(Math.max(...depths), 0);
  assert.equal(Math.min(...depths), -8);
});

test("the solid encloses the sum of its columns, with sides only where the depth steps", () => {
  // 3 by 2 cells; the middle scan position is thinner.
  const thickness = [10, 10, 6, 7, 10, 10];
  const mesh = buildMaterial(map(3, 2, thickness));
  assert.equal(mesh.columns, 6);
  assert.ok(Math.abs(enclosed(mesh) - 53) < 1e-4);
  assert.ok(facesOutwards(mesh));
  // Tops and bottoms 12; the outer wall 10 faces; steps: four across the scan axis, one between 6 and 7.
  assert.equal(mesh.indices.length / 6, 12 + 10 + 4 + 1);
  // Equal neighbours have no face between them.
  assert.equal(buildMaterial(map(2, 2, [5, 5, 5, 5])).indices.length / 6, 8 + 8);
});

test("without the scan surface the solid is open at the top", () => {
  const mesh = buildMaterial(map(2, 1, [4, 4], { showSurface: false }));
  assert.equal(mesh.indices.length / 6, 2 + 6);
  assert.ok(facesOutwards(mesh));
});

test("a cut builds only the part kept, and closes it where it was cut", () => {
  const mesh = buildMaterial(map(4, 2, [5, 5, 5, 5, 5, 5, 5, 5], { crop: { x0: 1, x1: 3, y0: 0, y1: 2 } }));
  assert.equal(mesh.columns, 4);
  assert.ok(Math.abs(enclosed(mesh) - 20) < 1e-5);
  const across = [...mesh.positions].filter((_, n) => n % 3 === 0);
  assert.equal(Math.min(...across), 1);
  assert.equal(Math.max(...across), 3);
});

test("a cell without a thickness is never material: it is marked on the scan surface or left out", () => {
  const input = map(4, 1, [5, NaN, NaN, NaN]);
  input.state.set([VALID, INVALID, UNKNOWN, UNKNOWN]);
  input.coverage.set([HIT, HIT, HIT, 0]);  // the third was passed over and holds nothing; the fourth never reached
  const mesh = buildMaterial(input);
  assert.equal(mesh.columns, 1);
  assert.equal(mesh.marked, 2);
  assert.ok(Math.abs(enclosed(mesh) - 5) < 1e-6);
  // The marks: grey for unusable echoes, pink for missed, flat on the surface.
  const colours = new Set<string>();
  for (let n = 0; n < mesh.colours.length; n += 3) {
    colours.add([0, 1, 2].map((k) => Math.round(mesh.colours[n + k] * 255)).join(","));
  }
  assert.ok(colours.has(GREY.join(",")));
  assert.ok(colours.has(PINK.join(",")));
  const far = [...mesh.positions].filter((_, n) => n % 3 === 0).reduce((a, b) => Math.max(a, b));
  assert.equal(far, 3);  // nothing is drawn for the cell never reached
});

test("a map too large is reduced, each column the thinnest wall of the cells it stands for", () => {
  // 4 by 4 cells, at most 4 columns: 2 by 2 cells to a column. One thin cell in the first block.
  const thickness = new Array<number>(16).fill(10);
  thickness[1 * 4 + 1] = 3;
  const mesh = buildMaterial(map(4, 4, thickness, { maxColumns: 4 }));
  assert.equal(mesh.reducedBy, 2);
  assert.equal(mesh.columns, 4);
  assert.ok(Math.abs(enclosed(mesh) - (4 * 3 + 3 * 4 * 10)) < 1e-4);
  // The reduced column takes the colour of the cell that gave its thickness.
  const reds = new Set<number>();
  for (let n = 0; n < mesh.colours.length; n += 3) {
    reds.add(Math.round(mesh.colours[n] * 255));
  }
  assert.ok(reds.has(5));
});
