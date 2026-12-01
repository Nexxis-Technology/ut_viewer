// Pictures drawn at the screen's resolution from more (or fewer) cells than there are pixels.
// Where several cells share a pixel the pixel shows the worst of them, never just one picked at
// random: the strongest amplitude, or the thinnest wall. Where a cell covers several pixels it is
// one flat colour. Both layouts are column-major: the value of column c, row r is at c * height + r.

import { INVALID, OUT_OF_RANGE, THICKNESS, VALID } from "../core/layout.ts";

export interface Raster {
  width: number;
  height: number;
  /** The picture of columns u0..u1 and rows v0..v1 (fractions allowed), `w` by `h` pixels. */
  render(u0: number, u1: number, v0: number, v1: number, w: number, h: number): ImageData;
}

/** A raster turned on its side: its rows across and its columns down. */
export function transposed(inner: Raster): Raster {
  return {
    width: inner.height,
    height: inner.width,
    render(u0, u1, v0, v1, w, h) {
      const upright = new Uint32Array(inner.render(v0, v1, u0, u1, h, w).data.buffer);
      const image = new ImageData(w, h);
      const turned = new Uint32Array(image.data.buffer);
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          turned[y * w + x] = upright[x * h + y];
        }
      }
      return image;
    },
  };
}

/** For each of `count` pixels across `low`..`high`, the first cell it covers and the one after its last. */
function spans(low: number, high: number, count: number, size: number): { from: Int32Array; to: Int32Array } {
  const from = new Int32Array(count);
  const to = new Int32Array(count);
  const step = (high - low) / count;
  for (let pixel = 0; pixel < count; pixel++) {
    // A pixel covers the cells its span touches; the small margins keep a boundary from adding a cell.
    const first = Math.max(0, Math.min(size - 1, Math.floor(low + pixel * step + 1e-9)));
    from[pixel] = first;
    to[pixel] = Math.max(first + 1, Math.min(size, Math.ceil(low + (pixel + 1) * step - 1e-9)));
  }
  return { from, to };
}

/**
 * Rectified amplitudes (255 = 100 %) through a table of 256 colours; a pixel shows the strongest
 * amplitude it covers. `filled` has one flag per column, or with `perCell` one per value; cells not
 * filled are left clear.
 */
export function amplitudeRaster(values: Uint8Array, width: number, height: number, filled: Uint8Array | null,
  perCell: boolean, colours: Uint8ClampedArray): Raster {
  return {
    width, height,
    render(u0, u1, v0, v1, w, h) {
      const image = new ImageData(w, h);
      const columns = spans(u0, u1, w, width);
      const rows = spans(v0, v1, h, height);
      for (let x = 0; x < w; x++) {
        for (let y = 0; y < h; y++) {
          let peak = -1;
          for (let column = columns.from[x]; column < columns.to[x]; column++) {
            if (!perCell && filled !== null && !filled[column]) {
              continue;
            }
            const base = column * height;
            for (let row = rows.from[y]; row < rows.to[y]; row++) {
              if (perCell && filled !== null && !filled[base + row]) {
                continue;
              }
              if (values[base + row] > peak) {
                peak = values[base + row];
              }
            }
          }
          if (peak >= 0) {
            image.data.set(colours.subarray(peak * 4, peak * 4 + 4), (y * w + x) * 4);
          }
        }
      }
      return image;
    },
  };
}

/**
 * A map's cells: a pixel shows the worst valid value it covers (the lowest thickness; the highest
 * of the other value modes), as the device TUI draws a C-scan. A pixel covering only cells with
 * unusable echoes is `noValue`; one covering nothing measured is left clear. Worse than any value
 * is a cell the probe passed and left nothing in (`missed`, one flag per cell): a pixel covering
 * one is `missedColour`, so that a gap shows however far out the picture is zoomed.
 */
export function mapRaster(values: Float32Array, state: Uint8Array, width: number, height: number, valueMode: number,
  colourOf: (value: number) => [number, number, number], noValue: [number, number, number],
  missed: Uint8Array | null = null, missedColour: [number, number, number] = [255, 255, 255]): Raster {
  const lowest = valueMode === THICKNESS;
  return {
    width, height,
    render(u0, u1, v0, v1, w, h) {
      const image = new ImageData(w, h);
      const columns = spans(u0, u1, w, width);
      const rows = spans(v0, v1, h, height);
      for (let x = 0; x < w; x++) {
        for (let y = 0; y < h; y++) {
          let worst = NaN;
          let unusable = false;
          let gap = false;
          for (let column = columns.from[x]; column < columns.to[x]; column++) {
            const base = column * height;
            for (let row = rows.from[y]; row < rows.to[y]; row++) {
              const cell = base + row;
              if (missed !== null && missed[cell]) {
                gap = true;
              } else if (state[cell] === VALID) {
                if (Number.isNaN(worst) || (lowest ? values[cell] < worst : values[cell] > worst)) {
                  worst = values[cell];
                }
              } else if (state[cell] === INVALID || state[cell] === OUT_OF_RANGE) {
                unusable = true;
              }
            }
          }
          const colour = gap ? missedColour : !Number.isNaN(worst) ? colourOf(worst) : unusable ? noValue : null;
          if (colour !== null) {
            image.data.set([colour[0], colour[1], colour[2], 255], (y * w + x) * 4);
          }
        }
      }
      return image;
    },
  };
}
