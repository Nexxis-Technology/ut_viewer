// The A-scan of one beam of one frame: amplitude against depth, on a fixed amplitude axis, with
// the frame's gates.

import type { FrameData } from "../api/types.ts";
import { TRIGGERED } from "../core/layout.ts";
import { el, tickLabel, ticks } from "./dom.ts";
import { DEPTH_COLOUR } from "./imagePane.ts";

const TEXT = "#aab2bd";
const GRID = "#2a303a";
const TRACE = "#e8ecf1";
const GATE_COLOURS = ["#ffd166", "#06d6a0", "#ef476f", "#73b7ff", "#c792ea", "#f78c6b"];
const RF = 1;  // UtSampleType: the samples are signed

export class AScanPane {
  readonly element: HTMLElement;
  /** Called with the sample the user picked. */
  onPick: ((sample: number) => void) | null = null;

  private readonly canvas = el("canvas");
  private readonly titleElement = el("span", { class: "title" }, "A-scan");
  private readonly readoutElement = el("span", { class: "readout" });
  private frame: FrameData | null = null;
  private beam = 0;
  private cursorSample: number | null = null;
  private depthWindow: { low: number; high: number } | null = null;
  /** Draw the depth axis from right to left: the shallowest depth at the right edge. */
  reversed = false;
  private message = "";
  private plot = { x: 0, y: 0, w: 1, h: 1 };
  private pending = false;

  constructor() {
    this.element = el("section", { class: "pane" },
      el("header", {}, this.titleElement, this.readoutElement),
      el("div", { class: "body" }, this.canvas));
    new ResizeObserver(() => this.draw()).observe(this.canvas.parentElement!);
    const pick = (event: PointerEvent) => {
      const sample = this.sampleUnder(event);
      if (sample !== null && (event.buttons & 1) !== 0) {
        this.onPick?.(sample);
      }
    };
    this.canvas.addEventListener("pointerdown", pick);
    this.canvas.addEventListener("pointermove", (event) => {
      pick(event);
      const sample = this.sampleUnder(event);
      const waves = this.frame?.waveforms;
      const axis = this.frame?.config.sample_axis;
      this.readoutElement.textContent = sample === null || !waves || !axis ? "" :
        `${(axis.origin + sample * axis.spacing).toFixed(2)} ${axis.unit}: ${waves[this.beam * axis.size + sample].toFixed(1)} %`;
    });
    this.canvas.addEventListener("pointerleave", () => { this.readoutElement.textContent = ""; });
  }

  /** The frame and beam to draw; null with a message when there is nothing to show. */
  setFrame(frame: FrameData | null, beam: number, message = ""): void {
    this.frame = frame;
    this.beam = beam;
    this.message = message;
    this.titleElement.textContent = frame === null ? "A-scan" : `A-scan: frame ${frame.frame}, beam ${beam}`;
    this.draw();
  }

  setCursor(sample: number | null): void {
    this.cursorSample = sample;
    this.draw();
  }

  draw(): void {
    if (!this.pending) {
      this.pending = true;
      requestAnimationFrame(() => {
        this.pending = false;
        this.paint();
      });
    }
  }

  /**
   * The part of the depth axis to show, in its unit, so that it lines up with a B-scan drawn above
   * this pane; null for all of the frame's own axis.
   */
  setDepthWindow(shown: { low: number; high: number } | null): void {
    this.depthWindow = shown;
    this.draw();
  }

  /** The depths at the left and right edges of the plot. */
  depths(): { low: number; high: number } | null {
    const axis = this.frame?.config.sample_axis;
    if (!axis) {
      return null;
    }
    return this.depthWindow ?? { low: axis.origin - axis.spacing / 2, high: axis.origin + (axis.size - 0.5) * axis.spacing };
  }

  private sampleUnder(event: MouseEvent): number | null {
    const axis = this.frame?.config.sample_axis;
    const shown = this.depths();
    if (!axis || !shown || !this.frame?.waveforms) {
      return null;
    }
    const bounds = this.canvas.getBoundingClientRect();
    const x = event.clientX - bounds.left;
    if (x < this.plot.x || x > this.plot.x + this.plot.w) {
      return null;
    }
    const along = (x - this.plot.x) / this.plot.w;
    const depth = shown.low + (this.reversed ? 1 - along : along) * (shown.high - shown.low);
    return Math.max(0, Math.min(axis.size - 1, Math.round((depth - axis.origin) / axis.spacing)));
  }

  private paint(): void {
    const holder = this.canvas.parentElement!;
    const width = holder.clientWidth;
    const height = holder.clientHeight;
    if (width < 2 || height < 2) {
      return;
    }
    const ratio = window.devicePixelRatio || 1;
    this.canvas.width = Math.round(width * ratio);
    this.canvas.height = Math.round(height * ratio);
    const context = this.canvas.getContext("2d")!;
    context.setTransform(ratio, 0, 0, ratio, 0, 0);
    context.font = "11px system-ui, sans-serif";
    const plot = { x: 56, y: 8, w: width - 56 - 12, h: height - 8 - 36 };
    this.plot = plot;
    if (plot.w < 8 || plot.h < 8) {
      return;
    }
    context.fillStyle = "#0b0d10";
    context.fillRect(plot.x, plot.y, plot.w, plot.h);

    const frame = this.frame;
    const axis = frame?.config.sample_axis;
    if (!frame || !axis || frame.waveforms === null) {
      context.fillStyle = TEXT;
      context.textAlign = "center";
      context.textBaseline = "middle";
      context.fillText(this.message, plot.x + plot.w / 2, plot.y + plot.h / 2);
      return;
    }
    // A fixed amplitude axis: signed samples from -100 to 100 %, others from 0 to 100 %.
    const low = frame.config.sample_type === RF ? -100 : 0;
    const high = 100;
    const { low: depthLow, high: depthHigh } = this.depths()!;
    const xOf = (depth: number) => plot.x +
      (this.reversed ? depthHigh - depth : depth - depthLow) / (depthHigh - depthLow) * plot.w;
    const yOf = (percent: number) => plot.y + (1 - (percent - low) / (high - low)) * plot.h;

    context.strokeStyle = GRID;
    context.fillStyle = TEXT;
    context.lineWidth = 1;
    context.textAlign = "right";
    context.textBaseline = "middle";
    const amplitudeTicks = ticks(low, high, Math.max(2, Math.floor(plot.h / 30)));
    for (const value of amplitudeTicks) {
      const y = Math.round(yOf(value)) + 0.5;
      stroke(context, plot.x, y, plot.x + plot.w, y);
      context.fillText(tickLabel(value, amplitudeTicks), plot.x - 7, y);
    }
    context.textAlign = "center";
    context.textBaseline = "top";
    const depthTicks = ticks(depthLow, depthHigh, Math.max(2, Math.floor(plot.w / 70)));
    for (const value of depthTicks) {
      const x = Math.round(xOf(value)) + 0.5;
      stroke(context, x, plot.y, x, plot.y + plot.h);
      context.fillText(tickLabel(value, depthTicks), x, plot.y + plot.h + 6);
    }
    context.fillText(`depth, ${axis.unit}`, plot.x + plot.w / 2, plot.y + plot.h + 20);
    context.save();
    context.translate(12, plot.y + plot.h / 2);
    context.rotate(-Math.PI / 2);
    context.textBaseline = "middle";
    context.fillText("amplitude, %", 0, 0);
    context.restore();

    context.save();
    context.beginPath();
    context.rect(plot.x, plot.y, plot.w, plot.h);
    context.clip();

    // Gates: the window used on this beam, and where it detected.
    frame.config.gates.forEach((gate, number) => {
      const results = frame.gates[gate.id];
      if (!results) {
        return;
      }
      const colour = GATE_COLOURS[number % GATE_COLOURS.length];
      const start = results.windowStart[this.beam];
      const end = results.windowEnd[this.beam];
      context.strokeStyle = colour;
      context.fillStyle = colour;
      if (end > start) {
        const y = plot.y + 10 + number * 12;
        context.lineWidth = 2;
        stroke(context, xOf(start), y, xOf(end), y);
        context.textAlign = "left";
        context.textBaseline = "bottom";
        context.fillText(gate.label || gate.id, Math.min(xOf(start), xOf(end)) + 2, y - 1);
      }
      if ((results.flags[this.beam] & TRIGGERED) !== 0) {
        context.lineWidth = 1;
        context.setLineDash([4, 3]);
        const x = Math.round(xOf(results.position[this.beam])) + 0.5;
        stroke(context, x, plot.y, x, plot.y + plot.h);
        context.setLineDash([]);
      }
    });

    // The trace: every sample when there is room, otherwise the range of each pixel column.
    context.strokeStyle = TRACE;
    context.lineWidth = 1;
    context.beginPath();
    const from = this.beam * axis.size;
    // The samples on screen, with one beyond each edge so that the line runs off it.
    const sampleAt = (depth: number) => (depth - axis.origin) / axis.spacing;
    const first = Math.max(0, Math.floor(sampleAt(depthLow)) - 1);
    const last = Math.min(axis.size - 1, Math.ceil(sampleAt(depthHigh)) + 1);
    if (last - first <= plot.w * 2) {
      for (let sample = first; sample <= last; sample++) {
        const x = xOf(axis.origin + sample * axis.spacing);
        const y = yOf(frame.waveforms[from + sample]);
        if (sample === first) {
          context.moveTo(x, y);
        } else {
          context.lineTo(x, y);
        }
      }
    } else {
      for (let pixel = 0; pixel < plot.w; pixel++) {
        // The depths this pixel column covers, shallowest first whichever way the axis runs.
        const depth = (at: number) => depthLow + (this.reversed ? plot.w - at : at) / plot.w * (depthHigh - depthLow);
        const [near, far] = this.reversed ? [depth(pixel + 1), depth(pixel)] : [depth(pixel), depth(pixel + 1)];
        const begin = Math.max(0, Math.floor(sampleAt(near)));
        const end = Math.min(axis.size, Math.max(begin + 1, Math.floor(sampleAt(far))));
        let least = Infinity;
        let most = -Infinity;
        for (let sample = begin; sample < end; sample++) {
          least = Math.min(least, frame.waveforms[from + sample]);
          most = Math.max(most, frame.waveforms[from + sample]);
        }
        if (most >= least) {
          context.moveTo(plot.x + pixel + 0.5, yOf(most));
          context.lineTo(plot.x + pixel + 0.5, yOf(least) + 1);
        }
      }
    }
    context.stroke();

    if (this.cursorSample !== null) {
      context.strokeStyle = DEPTH_COLOUR;
      const x = Math.round(xOf(axis.origin + this.cursorSample * axis.spacing)) + 0.5;
      stroke(context, x, plot.y, x, plot.y + plot.h);
    }
    context.restore();
  }
}

function stroke(context: CanvasRenderingContext2D, x0: number, y0: number, x1: number, y1: number): void {
  context.beginPath();
  context.moveTo(x0, y0);
  context.lineTo(x1, y1);
  context.stroke();
}
