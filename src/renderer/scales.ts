// Colour scales. A value keeps its colour whatever else is on screen: every scale is absolute and
// edited by the user, and nothing here ever fits a scale to the data. The map scale is the device
// TUI's (ncros2_device_registry tui/scan.py ColourScale): bands of `step` from `low` to `high`, the
// first and last also taking everything below and above, on the same blue-to-red ramp.

import { AMPLITUDE, THICKNESS, TOF } from "../core/layout.ts";

export interface ColourScale {
  low: number;
  high: number;
  step: number;
}

/** A value mode's unit on screen, and what one stored unit is in it. */
export const VALUE_UNITS: Record<number, { unit: string; factor: number; label: string }> = {
  [THICKNESS]: { unit: "mm", factor: 1, label: "Thickness" },
  [AMPLITUDE]: { unit: "%", factor: 1, label: "Amplitude" },
  [TOF]: { unit: "µs", factor: 1e6, label: "Time of flight" },
};

/** What a map shows until its scale is edited, by value mode, in the units above (the TUI's defaults). */
export const DEFAULT_SCALES: Record<number, ColourScale> = {
  [THICKNESS]: { low: 0, high: 25, step: 2.5 },
  [AMPLITUDE]: { low: 0, high: 100, step: 10 },
  [TOF]: { low: 0, high: 10, step: 1 },
};

/** The scale of waveform amplitudes (B-scans, slices and the volume), in percent of full scale. */
export const DEFAULT_WAVEFORM_SCALE: ColourScale = { low: 0, high: 100, step: 10 };

export const MAX_BANDS = 64;

// The TUI's 256-colour ramp (xterm colours 21 27 33 39 45 51 48 46 118 154 226 214 202 196).
const RAMP: Array<[number, number, number]> = [
  [0, 0, 255], [0, 95, 255], [0, 135, 255], [0, 175, 255], [0, 215, 255], [0, 255, 255], [0, 255, 135],
  [0, 255, 0], [135, 255, 0], [175, 255, 0], [255, 255, 0], [255, 175, 0], [255, 95, 0], [255, 0, 0],
];

/** The ramp's colour at `t` from 0 (lowest) to 1 (highest). */
export function rampColour(t: number): [number, number, number] {
  const position = Math.max(0, Math.min(1, t)) * (RAMP.length - 1);
  const below = Math.min(RAMP.length - 2, Math.floor(position));
  const part = position - below;
  const a = RAMP[below];
  const b = RAMP[below + 1];
  return [Math.round(a[0] + (b[0] - a[0]) * part), Math.round(a[1] + (b[1] - a[1]) * part),
    Math.round(a[2] + (b[2] - a[2]) * part)];
}

export function bandCount(scale: ColourScale): number {
  return Math.max(1, Math.ceil((scale.high - scale.low) / scale.step - 1e-9));
}

export function bandOf(scale: ColourScale, value: number): number {
  return Math.max(0, Math.min(bandCount(scale) - 1, Math.floor((value - scale.low) / scale.step + 1e-9)));
}

/** The colour of band `band` of `bands`: the ends of the bands on the ends of the ramp. */
export function bandColour(band: number, bands: number): [number, number, number] {
  return rampColour(bands <= 1 ? 0.5 : band / (bands - 1));
}

/** Why these values do not make a colour scale; null when they do. */
export function checkScale(low: number, high: number, step: number): string | null {
  if (![low, high, step].every(Number.isFinite)) {
    return "The scale needs three numbers.";
  }
  if (high <= low) {
    return "The scale's maximum must be above its minimum.";
  }
  if (step <= 0) {
    return "The scale's step must be positive.";
  }
  if ((high - low) / step > MAX_BANDS + 1e-9) {
    return `The step gives more than ${MAX_BANDS} colour bands; use a larger step or a narrower scale.`;
  }
  return null;
}

/**
 * The colours of the 256 rectified amplitudes (255 = 100 %) on a waveform scale, RGBA: continuous
 * from `low` to `high`, held at the ends.
 */
export function waveformColours(scale: ColourScale): Uint8ClampedArray {
  const colours = new Uint8ClampedArray(256 * 4);
  for (let value = 0; value < 256; value++) {
    const percent = value * 100 / 255;
    const [r, g, b] = rampColour((percent - scale.low) / (scale.high - scale.low));
    colours.set([r, g, b, 255], value * 4);
  }
  return colours;
}

// -- what the user set, kept between sessions --------------------------------------------------------
const STORAGE_KEY = "ut-viewer.scales.v1";

export interface Scales {
  map: Record<number, ColourScale>;
  waveform: ColourScale;
}

export function loadScales(): Scales {
  const scales: Scales = {
    map: { [THICKNESS]: { ...DEFAULT_SCALES[THICKNESS] }, [AMPLITUDE]: { ...DEFAULT_SCALES[AMPLITUDE] },
      [TOF]: { ...DEFAULT_SCALES[TOF] } },
    waveform: { ...DEFAULT_WAVEFORM_SCALE },
  };
  try {
    const stored = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "null") as Partial<Scales> | null;
    for (const mode of [THICKNESS, AMPLITUDE, TOF]) {
      const scale = stored?.map?.[mode];
      if (scale && checkScale(scale.low, scale.high, scale.step) === null) {
        scales.map[mode] = { low: scale.low, high: scale.high, step: scale.step };
      }
    }
    const waveform = stored?.waveform;
    if (waveform && checkScale(waveform.low, waveform.high, waveform.step) === null) {
      scales.waveform = { low: waveform.low, high: waveform.high, step: waveform.step };
    }
  } catch {
    // Nothing stored, or not readable: the defaults stand.
  }
  return scales;
}

export function saveScales(scales: Scales): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(scales));
  } catch {
    // Not kept for the next session; the scale still applies to this one.
  }
}
