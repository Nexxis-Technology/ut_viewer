// The probe marker: over the map it is a line across the footprint; past an edge, an arrow on that
// edge pointing the way the probe went, with how far past the edge it is.

import assert from "node:assert/strict";
import { test } from "node:test";

import { labelCentre, marker3d, offMapText, onScreen, outside, pastText } from "../src/renderer/probeMarker.ts";

const MAP = { scanLow: 0, scanHigh: 100, indexLow: 0, indexHigh: 20 };

test("how far a span lies past a window, either way round", () => {
  assert.equal(outside(0, 100, 40, 60), 0);
  assert.equal(outside(0, 100, -5, 3), 0, "overlapping at all is on screen");
  assert.equal(outside(0, 100, 135, 135), 35);
  assert.equal(outside(0, 100, -12, -20), -12);
  assert.equal(outside(100, 0, 135, 140), 35, "a window given high to low");
});

test("the distance past an edge, named only at a corner", () => {
  const scan = (distance: number) => ({ name: "scan", distance, unit: "mm" });
  const index = (distance: number) => ({ name: "index", distance, unit: "mm" });
  assert.equal(pastText([scan(35), index(0)]), "35 mm");
  assert.equal(pastText([scan(0), index(-2.25)]), "2.3 mm");
  assert.equal(pastText([scan(-35.4), index(12)]), "scan 35 mm, index 12 mm");
});

test("off the map, in words for the probe line", () => {
  assert.equal(offMapText({ scanMm: 50, indexLowMm: 5, indexHighMm: 15 }, MAP), "");
  assert.equal(offMapText({ scanMm: 135, indexLowMm: 5, indexHighMm: 15 }, MAP),
    "off the map: 35 mm past the end of its scan axis");
  assert.equal(offMapText({ scanMm: -10, indexLowMm: 25, indexHighMm: 30 }, MAP),
    "off the map: 10 mm before the start of its scan axis and 5 mm above its index axis");
});

test("over the map the marker is the footprint, cut to the map, with no arrow", () => {
  const marker = marker3d({ scanMm: 50, indexLowMm: -4, indexHighMm: 12 }, MAP, 0, 3, 8);
  assert.equal(marker.tip, null);
  assert.deepEqual(marker.head, []);
  assert.equal(marker.text, "");
  assert.deepEqual(marker.points.slice(0, 6), [50, 0, 0, 50, 0, 12]);
  assert.equal(marker.points.length, 4 * 6);
});

test("past the end of the scan axis the arrow leaves that edge and points along the scan", () => {
  const marker = marker3d({ scanMm: 135, indexLowMm: 5, indexHighMm: 15 }, MAP, 2, 3, 8);
  assert.deepEqual(marker.tip, [108, 2, 10]);
  assert.deepEqual(marker.points, [100, 2, 10, 108, 2, 10], "the shaft, from the edge outwards");
  // The head: a triangle from the tip back either side of the shaft.
  assert.deepEqual(marker.head.slice(0, 3), [108, 2, 10]);
  const [leftX, , leftZ, rightX, , rightZ] = marker.head.slice(3);
  assert.ok(leftX < 108 && rightX < 108);
  assert.ok(Math.abs((leftZ - 10) + (rightZ - 10)) < 1e-9 && leftZ !== rightZ);
  assert.equal(marker.text, "35 mm");
});

test("past a corner the arrow points out of the corner", () => {
  const marker = marker3d({ scanMm: -10, indexLowMm: 25, indexHighMm: 30 }, MAP, 0, 3, Math.SQRT2);
  const tip = marker.tip!;
  assert.ok(Math.abs(tip[0] - -1) < 1e-9 && Math.abs(tip[2] - 21) < 1e-9);
  assert.equal(marker.text, "scan 10 mm, index 5 mm");
});

test("a point of the scene on screen, and none behind the camera", () => {
  assert.deepEqual(onScreen({ x: 0, y: 0, z: 0.5 }, 200, 100), { left: 100, top: 50 });
  assert.deepEqual(onScreen({ x: 1, y: 1, z: 0.5 }, 200, 100), { left: 200, top: 0 });
  assert.equal(onScreen({ x: 0, y: 0, z: 1.5 }, 200, 100), null);
});

test("a label goes past the arrow's tip, clear of it", () => {
  // Pointing right: the label's centre is half its width and the gap beyond the tip.
  assert.deepEqual(labelCentre({ left: 0, top: 50 }, { left: 100, top: 50 }, 60, 14, 8), { left: 138, top: 50 });
  // Pointing down: half its height and the gap below.
  assert.deepEqual(labelCentre({ left: 50, top: 0 }, { left: 50, top: 100 }, 60, 14, 8), { left: 50, top: 115 });
  // Seen end on: above the tip.
  assert.deepEqual(labelCentre({ left: 50, top: 50 }, { left: 50, top: 50 }, 60, 14, 8), { left: 50, top: 35 });
});
