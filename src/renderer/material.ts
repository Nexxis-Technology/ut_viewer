// The material as a solid, built from a map's cells: flat on the scan surface and as deep under
// each cell as the cell's thickness. Every cell is a square column of its own thickness, so the
// solid shows the data as it is, with nothing smoothed between cells. Where it is cut (cropped
// along the scan or index axis) the cut faces show the wall's profile.
//
// No drawing here and no three.js: this only makes the triangles, so that it can be tested alone.

import { INVALID, OUT_OF_RANGE, VALID } from "../core/layout.ts";
import { isMissed } from "../core/coverage.ts";

export interface MaterialInput {
  xSize: number;
  ySize: number;
  /** Per cell, flat (cell = i * ySize + j). */
  thicknessMm: Float32Array;
  state: Uint8Array;
  coverage: Uint8Array;
  /** The part of the map to build, in cells: start inclusive, end exclusive. */
  crop: { x0: number; x1: number; y0: number; y1: number };
  /** Whether the scan surface is drawn; without it the far surface can be seen from above. */
  showSurface: boolean;
  /** The colour of a cell that has a value, each part 0 to 255. */
  colourOf(cell: number): [number, number, number];
  /** The colours of a cell with only unusable echoes, and of one the probe passed and left nothing in. */
  noValue: [number, number, number];
  missed: [number, number, number];
  /** The most columns to build; a larger map is reduced, each column standing for a square of cells. */
  maxColumns: number;
}

export interface MaterialMesh {
  /**
   * Three numbers per corner: across in cells along the scan axis, down in millimetres (0 at the
   * scan surface, negative into the material), and cells along the index axis.
   */
  positions: Float32Array;
  normals: Float32Array;
  /** Three numbers per corner, each 0 to 1. */
  colours: Float32Array;
  indices: Uint32Array;
  /** How many cells along each axis one column stands for: 1 when the map is built cell for cell. */
  reducedBy: number;
  /** Columns of material built, and cells marked as having no measurement. */
  columns: number;
  marked: number;
  /** The thickest column built, millimetres. */
  deepestMm: number;
}

const NONE = 0;
const UNUSABLE = 1;
const MISSED = 2;

export function buildMaterial(input: MaterialInput): MaterialMesh {
  const x0 = Math.max(0, Math.min(input.xSize, Math.floor(input.crop.x0)));
  const x1 = Math.max(x0, Math.min(input.xSize, Math.ceil(input.crop.x1)));
  const y0 = Math.max(0, Math.min(input.ySize, Math.floor(input.crop.y0)));
  const y1 = Math.max(y0, Math.min(input.ySize, Math.ceil(input.crop.y1)));
  let reducedBy = 1;
  while (Math.ceil((x1 - x0) / reducedBy) * Math.ceil((y1 - y0) / reducedBy) > input.maxColumns) {
    reducedBy++;
  }
  const nx = Math.ceil((x1 - x0) / reducedBy);
  const ny = Math.ceil((y1 - y0) / reducedBy);

  // Each column: the thinnest valid wall of the cells it stands for (NaN for none), the cell that
  // gave it, and what to mark when it has no wall at all.
  const thickness = new Float32Array(nx * ny).fill(NaN);
  const from = new Int32Array(nx * ny).fill(-1);
  const mark = new Uint8Array(nx * ny);
  for (let bx = 0; bx < nx; bx++) {
    for (let by = 0; by < ny; by++) {
      const column = bx * ny + by;
      for (let i = x0 + bx * reducedBy; i < Math.min(x1, x0 + (bx + 1) * reducedBy); i++) {
        for (let j = y0 + by * reducedBy; j < Math.min(y1, y0 + (by + 1) * reducedBy); j++) {
          const cell = i * input.ySize + j;
          const state = input.state[cell];
          if (state === VALID) {
            if (!(input.thicknessMm[cell] >= thickness[column])) {
              thickness[column] = input.thicknessMm[cell];
              from[column] = cell;
            }
          } else if (isMissed(input.coverage[cell], state)) {
            mark[column] = MISSED;
          } else if ((state === INVALID || state === OUT_OF_RANGE) && mark[column] === NONE) {
            mark[column] = UNUSABLE;
          }
        }
      }
    }
  }
  /** A column's depth as its neighbours see it: nothing where it has no wall or is outside the part built. */
  const depth = (bx: number, by: number): number => {
    if (bx < 0 || bx >= nx || by < 0 || by >= ny) {
      return 0;
    }
    const value = thickness[bx * ny + by];
    return value > 0 ? value : 0;
  };

  // Faces are counted, then written: one pass over the columns each.
  let positions = new Float32Array(0);
  let normals = new Float32Array(0);
  let colours = new Float32Array(0);
  let indices = new Uint32Array(0);
  let faces = 0;
  let writing = false;
  const face = (corners: number[], normal: [number, number, number], colour: [number, number, number],
    shade: number) => {
    if (writing) {
      positions.set(corners, faces * 12);
      for (let corner = 0; corner < 4; corner++) {
        normals.set(normal, faces * 12 + corner * 3);
        colours.set([colour[0] / 255 * shade, colour[1] / 255 * shade, colour[2] / 255 * shade],
          faces * 12 + corner * 3);
      }
      const first = faces * 4;
      indices.set([first, first + 1, first + 2, first, first + 2, first + 3], faces * 6);
    }
    faces++;
  };

  let columns = 0;
  let marked = 0;
  let deepestMm = 0;
  const pass = () => {
    faces = 0;
    columns = 0;
    marked = 0;
    for (let bx = 0; bx < nx; bx++) {
      for (let by = 0; by < ny; by++) {
        const column = bx * ny + by;
        const xa = x0 + bx * reducedBy;
        const xb = Math.min(x1, xa + reducedBy);
        const za = y0 + by * reducedBy;
        const zb = Math.min(y1, za + reducedBy);
        const t = depth(bx, by);
        if (t === 0) {
          if (mark[column] !== NONE) {
            // No wall is known here: a flat mark on the scan surface, never material.
            face([xa, 0, za, xa, 0, zb, xb, 0, zb, xb, 0, za], [0, 1, 0],
              mark[column] === MISSED ? input.missed : input.noValue, 1);
            marked++;
          }
          continue;
        }
        columns++;
        deepestMm = Math.max(deepestMm, t);
        const colour = input.colourOf(from[column]);
        if (input.showSurface) {
          face([xa, 0, za, xa, 0, zb, xb, 0, zb, xb, 0, za], [0, 1, 0], colour, 1);
        }
        face([xa, -t, za, xb, -t, za, xb, -t, zb, xa, -t, zb], [0, -1, 0], colour, 1);
        // A side is drawn where this column is deeper than its neighbour, from the neighbour's depth down.
        const right = depth(bx + 1, by);
        if (t > right) {
          face([xb, -right, za, xb, -right, zb, xb, -t, zb, xb, -t, za], [1, 0, 0], colour, 0.82);
        }
        const left = depth(bx - 1, by);
        if (t > left) {
          face([xa, -left, zb, xa, -left, za, xa, -t, za, xa, -t, zb], [-1, 0, 0], colour, 0.82);
        }
        const front = depth(bx, by + 1);
        if (t > front) {
          face([xb, -front, zb, xa, -front, zb, xa, -t, zb, xb, -t, zb], [0, 0, 1], colour, 0.9);
        }
        const back = depth(bx, by - 1);
        if (t > back) {
          face([xa, -back, za, xb, -back, za, xb, -t, za, xa, -t, za], [0, 0, -1], colour, 0.9);
        }
      }
    }
  };
  pass();
  positions = new Float32Array(faces * 12);
  normals = new Float32Array(faces * 12);
  colours = new Float32Array(faces * 12);
  indices = new Uint32Array(faces * 6);
  writing = true;
  pass();
  return { positions, normals, colours, indices, reducedBy, columns, marked, deepestMm };
}
