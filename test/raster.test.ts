// The pictures of the 2D panes: a pixel that covers several cells shows the worst of them.

import assert from "node:assert/strict";
import { test } from "node:test";

import { INVALID, NO_COUPLING, THICKNESS, AMPLITUDE, VALID } from "../src/core/layout.ts";
import { amplitudeRaster, mapRaster, transposed } from "../src/renderer/raster.ts";

// Node has no ImageData; the rasters only need its three fields.
(globalThis as Record<string, unknown>).ImageData = class {
  readonly data: Uint8ClampedArray;
  readonly width: number;
  readonly height: number;
  constructor(width: number, height: number) {
    this.width = width;
    this.height = height;
    this.data = new Uint8ClampedArray(width * height * 4);
  }
};

/** A colour table in which an amplitude's red is the amplitude itself. */
const COLOURS = Uint8ClampedArray.from({ length: 1024 }, (_, n) => (n % 4 === 0 ? n / 4 : n % 4 === 3 ? 255 : 0));

function reds(image: ImageData): number[] {
  return [...Array(image.width * image.height).keys()].map((pixel) => image.data[pixel * 4]);
}

function alphas(image: ImageData): number[] {
  return [...Array(image.width * image.height).keys()].map((pixel) => image.data[pixel * 4 + 3]);
}

test("a pixel shows the strongest amplitude of the cells it covers", () => {
  // Two columns of six samples, column-major; a one-sample echo of 200 in the first.
  const values = Uint8Array.of(1, 2, 200, 4, 5, 6, 10, 20, 30, 40, 50, 60);
  const raster = amplitudeRaster(values, 2, 6, null, false, COLOURS);
  // Six rows shown in two pixels: each pixel is the peak of three samples.
  assert.deepEqual(reds(raster.render(0, 2, 0, 6, 2, 2)), [200, 30, 6, 60]);
  // Everything in one pixel.
  assert.deepEqual(reds(raster.render(0, 2, 0, 6, 1, 1)), [200]);
  // Part of the picture: the first column's rows 3 to 5 only.
  assert.deepEqual(reds(raster.render(0, 1, 3, 6, 1, 1)), [6]);
});

test("a cell shown larger than a pixel is one flat colour", () => {
  const values = Uint8Array.of(7, 9);
  const raster = amplitudeRaster(values, 1, 2, null, false, COLOURS);
  assert.deepEqual(reds(raster.render(0, 1, 0, 2, 2, 4)), [7, 7, 7, 7, 9, 9, 9, 9]);
});

test("cells without an A-scan are left clear", () => {
  const values = Uint8Array.of(50, 50, 60, 60, 70, 70);
  const byColumn = amplitudeRaster(values, 3, 2, Uint8Array.of(1, 0, 1), false, COLOURS);
  assert.deepEqual(alphas(byColumn.render(0, 3, 0, 2, 3, 1)), [255, 0, 255]);
  // A pixel over a filled and an empty column shows the filled one.
  assert.deepEqual(reds(byColumn.render(0, 2, 0, 2, 1, 1)), [50]);
  const byCell = amplitudeRaster(values, 3, 2, Uint8Array.of(1, 0, 0, 0, 1, 1), true, COLOURS);
  assert.deepEqual(alphas(byCell.render(0, 3, 0, 2, 3, 2)), [255, 0, 255, 0, 0, 255]);
});

test("a map pixel shows the worst valid value: the thinnest wall, or the highest of the other modes", () => {
  const values = Float32Array.of(12, 4, 9, 11);
  const state = Uint8Array.of(VALID, VALID, VALID, VALID);
  const colour = (value: number): [number, number, number] => [value, 0, 0];
  const grey: [number, number, number] = [99, 99, 99];
  assert.deepEqual(reds(mapRaster(values, state, 4, 1, THICKNESS, colour, grey).render(0, 4, 0, 1, 2, 1)), [4, 9]);
  assert.deepEqual(reds(mapRaster(values, state, 4, 1, AMPLITUDE, colour, grey).render(0, 4, 0, 1, 2, 1)), [12, 11]);
});

test("a map pixel is grey over unusable echoes alone, and clear where nothing was measured", () => {
  const values = Float32Array.of(0, 8, 0, 0, 0, 0);
  const state = Uint8Array.of(INVALID, VALID, INVALID, NO_COUPLING, 0, 0);
  const colour = (value: number): [number, number, number] => [value, 0, 0];
  const image = mapRaster(values, state, 6, 1, THICKNESS, colour, [99, 99, 99]).render(0, 6, 0, 1, 3, 1);
  assert.deepEqual(reds(image), [8, 99, 0]);
  assert.deepEqual(alphas(image), [255, 255, 0]);
});

test("a raster turned on its side has its rows across and its columns down", () => {
  // Two columns of three samples: turned, the samples run across and the columns down.
  const values = Uint8Array.of(1, 2, 3, 10, 20, 30);
  const turned = transposed(amplitudeRaster(values, 2, 3, null, false, COLOURS));
  assert.equal(turned.width, 3);
  assert.equal(turned.height, 2);
  assert.deepEqual(reds(turned.render(0, 3, 0, 2, 3, 2)), [1, 2, 3, 10, 20, 30]);
  // A part of it, and several cells to a pixel: still the strongest of them.
  assert.deepEqual(reds(turned.render(1, 3, 1, 2, 2, 1)), [20, 30]);
  assert.deepEqual(reds(turned.render(0, 3, 0, 2, 1, 2)), [3, 30]);
});
