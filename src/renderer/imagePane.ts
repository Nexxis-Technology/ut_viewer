// A pane that shows one image on two labelled axes, with a cursor, a legend, zoom and pan. The
// C-scan, the slices and a frame's B-scan are all this pane with different images.

import { el, tickLabel, ticks, zoomButtons, zoomFactor, zoomsWith } from "./dom.ts";
import { outside, pastText } from "./probeMarker.ts";
import type { Raster } from "./raster.ts";

/** One axis of an image: the coordinate of the centre of column or row n is origin + n * spacing. */
export interface Axis {
  label: string;
  unit: string;
  origin: number;
  spacing: number;
  size: number;
}

/** The colour scale drawn beside an image. */
export interface Legend {
  unit: string;
  low: number;
  high: number;
  /** The colour at a fraction of the way from low (0) to high (1). */
  colourAt(fraction: number): [number, number, number];
  /** The values labelled along the bar. */
  marks: number[];
}

/** A line drawn over an image, from one point to another in the units of its axes. */
export interface Mark {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  colour: string;
  /**
   * When none of the line is on screen (past the image's edge, or out of the part zoomed into), an
   * arrow on the edge it is past, pointing to it, with how far past that edge it is.
   */
  pointer?: boolean;
}

export const SCAN_COLOUR = "#ff9f1c";
export const INDEX_COLOUR = "#2ec4b6";
export const DEPTH_COLOUR = "#e86bff";

const TEXT = "#aab2bd";
const GRID = "#3a4250";
const PLOT_BACKGROUND = "#0b0d10";
const FONT = "11px system-ui, sans-serif";

interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/**
 * An axis shared by several panes, so that what lines up in the data lines up on screen: the part
 * of the axis shown (as fractions of its length, so panes at different resolutions agree) and,
 * when one pane leads, where on screen that pane drew it.
 */
export class AxisLink {
  low = 0;
  high = 1;
  /** Where the leading pane drew the axis: pixels from its left or top edge. */
  span: { start: number; length: number } | null = null;
  private readonly watchers: Array<() => void> = [];

  watch(watcher: () => void): void {
    this.watchers.push(watcher);
  }

  show(low: number, high: number): void {
    if (low !== this.low || high !== this.high) {
      this.low = low;
      this.high = high;
      this.watchers.forEach((watcher) => watcher());
    }
  }

  place(start: number, length: number): void {
    if (this.span === null || Math.abs(this.span.start - start) > 0.25 || Math.abs(this.span.length - length) > 0.25) {
      this.span = { start, length };
      this.watchers.forEach((watcher) => watcher());
    }
  }
}

export class ImagePane {
  readonly element: HTMLElement;
  /** Called when the user picks a column and row (a click or a drag). */
  onPick: ((column: number, row: number) => void) | null = null;
  /** What to say about the column and row under the pointer. */
  onHover: ((column: number, row: number) => string) | null = null;
  /** Draw with the two axes' units the same length on screen. */
  proportional = false;
  /**
   * Whether shared axes are drawn where the leading pane drew them. Off while this pane is shown
   * alone at another size: the axes then take the room this pane has.
   */
  aligned = true;
  /**
   * Draw the horizontal axis from right to left: column 0 at the right edge. Columns keep their
   * numbers everywhere else (the cursor, picks, the shared axis).
   */
  reversedX = false;

  protected readonly canvas: HTMLCanvasElement;
  private readonly titleElement: HTMLElement;
  private readonly noteElement: HTMLElement;
  private readonly readoutElement: HTMLElement;
  private readonly zoom = zoomButtons(() => this.zoomBy(1.5), () => this.resetZoom(), () => this.zoomBy(1 / 1.5));
  private readonly source = document.createElement("canvas");
  private image: Raster | null = null;
  /** What `source` holds: the raster, the part of it and the size it was drawn at. */
  private drawn: { raster: Raster; key: string } | null = null;
  private xAxis: Axis | null = null;
  private yAxis: Axis | null = null;
  private message = "";
  private legend: Legend | null = null;
  private marks: Mark[] = [];
  private cursorColumn: number | null = null;
  private cursorRow: number | null = null;
  // The part of the image on screen, in columns and rows: this pane's own, unless an axis is shared.
  private own = { u0: 0, u1: 1, v0: 0, v1: 1 };
  private linkX: AxisLink | null = null;
  private linkY: AxisLink | null = null;
  private leads = false;
  private plot: Rect = { x: 0, y: 0, w: 1, h: 1 };
  private pending = false;
  private panFrom: { x: number; y: number; u0: number; u1: number; v0: number; v1: number } | null = null;

  /** Where a pane puts controls of its own, in its header. */
  readonly headerTools: HTMLElement = el("span", { class: "tools" });
  private readonly columnColour: string;
  private readonly rowColour: string;

  /** `columnColour` and `rowColour` are the colours of the cursor's vertical and horizontal lines. */
  constructor(title: string, columnColour: string, rowColour: string) {
    this.columnColour = columnColour;
    this.rowColour = rowColour;
    this.titleElement = el("span", { class: "title" }, title);
    this.noteElement = el("span", { class: "note" });
    this.readoutElement = el("span", { class: "readout" });
    this.canvas = el("canvas");
    this.element = el("section", { class: "pane" },
      el("header", {}, this.titleElement, this.headerTools, this.noteElement, this.readoutElement, this.zoom.element),
      el("div", { class: "body" }, this.canvas));
    new ResizeObserver(() => this.draw()).observe(this.canvas.parentElement!);
    this.canvas.addEventListener("pointerdown", (event) => this.pointerDown(event));
    this.canvas.addEventListener("pointermove", (event) => this.pointerMove(event));
    this.canvas.addEventListener("pointerup", () => { this.panFrom = null; });
    this.canvas.addEventListener("pointerleave", () => { this.readoutElement.textContent = ""; });
    this.canvas.addEventListener("wheel", (event) => this.wheel(event), { passive: false });
    this.canvas.addEventListener("dblclick", () => this.resetZoom());
    this.canvas.addEventListener("contextmenu", (event) => event.preventDefault());
  }

  /**
   * Shares this pane's horizontal and vertical axes with other panes (null for an axis of its
   * own). The pane that `leads` decides where the shared axes are drawn; the others follow it.
   */
  link(x: AxisLink | null, y: AxisLink | null, leads = false): void {
    this.linkX = x;
    this.linkY = y;
    this.leads = leads;
    x?.watch(() => this.draw());
    y?.watch(() => this.draw());
  }

  private get window(): { u0: number; u1: number; v0: number; v1: number } {
    const columns = this.xAxis?.size ?? 1;
    const rows = this.yAxis?.size ?? 1;
    return {
      u0: this.linkX ? this.linkX.low * columns : this.own.u0,
      u1: this.linkX ? this.linkX.high * columns : this.own.u1,
      v0: this.linkY ? this.linkY.low * rows : this.own.v0,
      v1: this.linkY ? this.linkY.high * rows : this.own.v1,
    };
  }

  private set window(shown: { u0: number; u1: number; v0: number; v1: number }) {
    this.own = shown;
    this.linkX?.show(shown.u0 / (this.xAxis?.size ?? 1), shown.u1 / (this.xAxis?.size ?? 1));
    this.linkY?.show(shown.v0 / (this.yAxis?.size ?? 1), shown.v1 / (this.yAxis?.size ?? 1));
  }

  setTitle(text: string): void {
    this.titleElement.textContent = text;
  }

  /** A note beside the title; `warning` is one the user should act on. */
  setNote(text: string, warning = ""): void {
    this.noteElement.replaceChildren(text, warning ? el("span", { class: "alarm" }, warning) : "");
  }

  /** Lines over the image, in the units of its axes. */
  setMarks(marks: Mark[]): void {
    this.marks = marks;
    this.draw();
  }

  /** The image and its axes; null with a message when there is nothing to show. */
  setImage(image: Raster | null, xAxis: Axis | null = null, yAxis: Axis | null = null, message = ""): void {
    const resized = xAxis?.size !== this.xAxis?.size || yAxis?.size !== this.yAxis?.size;
    this.image = image;
    this.xAxis = xAxis;
    this.yAxis = yAxis;
    this.message = message;
    if (resized) {
      this.resetZoom();
    } else {
      this.draw();
    }
  }

  setLegend(legend: Legend | null): void {
    this.legend = legend;
    this.draw();
  }

  setCursor(column: number | null, row: number | null): void {
    this.cursorColumn = column;
    this.cursorRow = row;
    this.draw();
  }

  resetZoom(): void {
    this.window = { u0: 0, u1: this.xAxis?.size ?? 1, v0: 0, v1: this.yAxis?.size ?? 1 };
    this.draw();
  }

  /** Zooms about the middle of what is on screen: a factor above 1 shows more, below 1 less. */
  zoomBy(factor: number): void {
    const { u0, u1, v0, v1 } = this.window;
    const u = (u0 + u1) / 2;
    const v = (v0 + v1) / 2;
    this.setWindow(u - (u - u0) * factor, u + (u1 - u) * factor, v - (v - v0) * factor, v + (v1 - v) * factor);
  }

  /** Draws on the next animation frame, however often it is asked. */
  draw(): void {
    if (!this.pending) {
      this.pending = true;
      requestAnimationFrame(() => {
        this.pending = false;
        this.paint();
      });
    }
  }

  // -- drawing -----------------------------------------------------------------------------------
  private paint(): void {
    const holder = this.canvas.parentElement!;
    const width = holder.clientWidth;
    const height = holder.clientHeight;
    if (width < 2 || height < 2) {
      return;
    }
    const ratio = window.devicePixelRatio || 1;
    if (this.canvas.width !== Math.round(width * ratio) || this.canvas.height !== Math.round(height * ratio)) {
      this.canvas.width = Math.round(width * ratio);
      this.canvas.height = Math.round(height * ratio);
    }
    const context = this.canvas.getContext("2d")!;
    context.setTransform(ratio, 0, 0, ratio, 0, 0);
    context.clearRect(0, 0, width, height);
    context.font = FONT;

    const area: Rect = { x: 56, y: 8, w: width - 56 - (this.legend ? 78 : 12), h: height - 8 - 36 };
    if (area.w < 8 || area.h < 8) {
      return;
    }
    if (this.image === null || this.xAxis === null || this.yAxis === null) {
      this.plot = area;
      context.fillStyle = PLOT_BACKGROUND;
      context.fillRect(area.x, area.y, area.w, area.h);
      context.fillStyle = TEXT;
      context.textAlign = "center";
      context.textBaseline = "middle";
      wrapText(context, this.message, area.x + area.w / 2, area.y + area.h / 2, area.w - 24);
      return;
    }
    const { u0, u1, v0, v1 } = this.window;
    // How far in: the more magnified of the two axes.
    this.zoom.label.textContent =
      `${Math.round(Math.max(this.xAxis.size / (u1 - u0), this.yAxis.size / (v1 - v0)) * 100)}%`;
    let plot = { ...area };
    if (this.proportional) {
      const across = (u1 - u0) * Math.abs(this.xAxis.spacing);
      const down = (v1 - v0) * Math.abs(this.yAxis.spacing);
      const scale = Math.min(area.w / across, area.h / down);
      plot = { x: area.x + (area.w - across * scale) / 2, y: area.y, w: across * scale, h: down * scale };
    }
    // A shared axis is drawn where the leading pane drew it, so that the panes line up.
    if (this.leads) {
      this.linkX?.place(plot.x, plot.w);
      this.linkY?.place(plot.y, plot.h);
    } else if (this.aligned) {
      if (this.linkX?.span) {
        plot.x = this.linkX.span.start;
        plot.w = this.linkX.span.length;
      }
      if (this.linkY?.span) {
        plot.y = this.linkY.span.start;
        plot.h = this.linkY.span.length;
      }
    }
    this.plot = plot;

    context.fillStyle = PLOT_BACKGROUND;
    context.fillRect(plot.x, plot.y, plot.w, plot.h);
    // The picture is made at the screen's own resolution, and again only when it would differ.
    const pixelsAcross = Math.max(1, Math.round(plot.w * ratio));
    const pixelsDown = Math.max(1, Math.round(plot.h * ratio));
    const key = `${u0}/${u1}/${v0}/${v1}/${pixelsAcross}/${pixelsDown}`;
    if (this.drawn?.raster !== this.image || this.drawn.key !== key) {
      this.source.width = pixelsAcross;
      this.source.height = pixelsDown;
      this.source.getContext("2d")!.putImageData(this.image.render(u0, u1, v0, v1, pixelsAcross, pixelsDown), 0, 0);
      this.drawn = { raster: this.image, key };
    }
    context.imageSmoothingEnabled = false;
    if (this.reversedX) {
      context.save();
      context.translate(plot.x + plot.w, plot.y);
      context.scale(-1, 1);
      context.drawImage(this.source, 0, 0, plot.w, plot.h);
      context.restore();
    } else {
      context.drawImage(this.source, plot.x, plot.y, plot.w, plot.h);
    }
    /** Where a fraction of the way along the horizontal axis is on screen. */
    const across = (fraction: number) => plot.x + (this.reversedX ? 1 - fraction : fraction) * plot.w;
    context.strokeStyle = GRID;
    context.lineWidth = 1;
    context.strokeRect(plot.x + 0.5, plot.y + 0.5, plot.w - 1, plot.h - 1);

    // Axes: the coordinate at the left edge of column u is origin + (u - 0.5) * spacing.
    const xLow = this.xAxis.origin + (u0 - 0.5) * this.xAxis.spacing;
    const xHigh = this.xAxis.origin + (u1 - 0.5) * this.xAxis.spacing;
    const yLow = this.yAxis.origin + (v0 - 0.5) * this.yAxis.spacing;
    const yHigh = this.yAxis.origin + (v1 - 0.5) * this.yAxis.spacing;
    context.fillStyle = TEXT;
    context.strokeStyle = GRID;
    context.textAlign = "center";
    context.textBaseline = "top";
    const xTicks = ticks(xLow, xHigh, Math.max(2, Math.floor(plot.w / 70)));
    for (const value of xTicks) {
      const x = across((value - xLow) / (xHigh - xLow));
      line(context, x, plot.y + plot.h, x, plot.y + plot.h + 4);
      context.fillText(tickLabel(value, xTicks), x, plot.y + plot.h + 6);
    }
    context.fillText(`${this.xAxis.label}${this.xAxis.unit ? `, ${this.xAxis.unit}` : ""}`, plot.x + plot.w / 2,
      plot.y + plot.h + 20);
    context.textAlign = "right";
    context.textBaseline = "middle";
    const yTicks = ticks(yLow, yHigh, Math.max(2, Math.floor(plot.h / 34)));
    for (const value of yTicks) {
      const y = plot.y + (value - yLow) / (yHigh - yLow) * plot.h;
      line(context, plot.x - 4, y, plot.x, y);
      context.fillText(tickLabel(value, yTicks), plot.x - 7, y);
    }
    const yLabel = `${this.yAxis.label}${this.yAxis.unit ? `, ${this.yAxis.unit}` : ""}`;
    if (context.measureText(yLabel).width <= plot.h) {  // left out when the plot is too short to hold it
      context.save();
      context.translate(plot.x - 44, plot.y + plot.h / 2);
      context.rotate(-Math.PI / 2);
      context.textAlign = "center";
      context.textBaseline = "middle";
      context.fillText(yLabel, 0, 0);
      context.restore();
    }

    // The cursor: a line through the middle of its column and of its row.
    context.save();
    context.beginPath();
    context.rect(plot.x, plot.y, plot.w, plot.h);
    context.clip();
    context.lineWidth = 1;
    if (this.cursorColumn !== null) {
      const x = Math.round(across((this.cursorColumn + 0.5 - u0) / (u1 - u0))) + 0.5;
      context.strokeStyle = this.columnColour;
      line(context, x, plot.y, x, plot.y + plot.h);
    }
    if (this.cursorRow !== null) {
      const y = Math.round(plot.y + (this.cursorRow + 0.5 - v0) / (v1 - v0) * plot.h) + 0.5;
      context.strokeStyle = this.rowColour;
      line(context, plot.x, y, plot.x + plot.w, y);
    }
    // Marks, each a dark line under a bright one so that it shows over any colour.
    const xOf = (value: number) => across((value - xLow) / (xHigh - xLow));
    const yOf = (value: number) => plot.y + (value - yLow) / (yHigh - yLow) * plot.h;
    for (const mark of this.marks) {
      for (const [width, colour] of [[5, "#000000"], [2.5, mark.colour]] as Array<[number, string]>) {
        context.lineWidth = width;
        context.strokeStyle = colour;
        line(context, xOf(mark.x0), yOf(mark.y0), xOf(mark.x1), yOf(mark.y1));
      }
    }
    // A mark that points, when none of it is on screen: an arrow on the edge it is past.
    for (const mark of this.marks) {
      const pastX = outside(xLow, xHigh, mark.x0, mark.x1);
      const pastY = outside(yLow, yHigh, mark.y0, mark.y1);
      if (!mark.pointer || (pastX === 0 && pastY === 0)) {
        continue;
      }
      const inset = 12;
      const target = { x: xOf((mark.x0 + mark.x1) / 2), y: yOf((mark.y0 + mark.y1) / 2) };
      const at = {
        x: Math.max(plot.x + inset, Math.min(plot.x + plot.w - inset, target.x)),
        y: Math.max(plot.y + inset, Math.min(plot.y + plot.h - inset, target.y)),
      };
      paintPointer(context, at, target, mark.colour, pastText([
        { name: this.xAxis.label, distance: pastX, unit: this.xAxis.unit },
        { name: this.yAxis.label, distance: pastY, unit: this.yAxis.unit },
      ]));
    }
    context.lineWidth = 1;
    context.restore();

    if (this.legend) {
      paintLegend(context, this.legend, { x: width - 66, y: area.y + 20, w: 14, h: Math.max(20, area.h - 20) });
    }
  }

  // -- pointer -----------------------------------------------------------------------------------
  /** The column and row under a pointer position, as fractions; null outside the plot or with no image. */
  private under(event: MouseEvent): { u: number; v: number } | null {
    if (this.image === null) {
      return null;
    }
    const bounds = this.canvas.getBoundingClientRect();
    const x = event.clientX - bounds.left;
    const y = event.clientY - bounds.top;
    const { plot, window: view } = this;
    if (x < plot.x || x > plot.x + plot.w || y < plot.y || y > plot.y + plot.h) {
      return null;
    }
    const along = (x - plot.x) / plot.w;
    return {
      u: view.u0 + (this.reversedX ? 1 - along : along) * (view.u1 - view.u0),
      v: view.v0 + (y - plot.y) / plot.h * (view.v1 - view.v0),
    };
  }

  private cellUnder(event: MouseEvent): { column: number; row: number } | null {
    const at = this.under(event);
    if (at === null) {
      return null;
    }
    return {
      column: Math.max(0, Math.min(this.xAxis!.size - 1, Math.floor(at.u))),
      row: Math.max(0, Math.min(this.yAxis!.size - 1, Math.floor(at.v))),
    };
  }

  private pointerDown(event: PointerEvent): void {
    if (event.button === 0) {
      const cell = this.cellUnder(event);
      if (cell !== null) {
        this.canvas.setPointerCapture(event.pointerId);
        this.onPick?.(cell.column, cell.row);
      }
    } else if (this.image !== null) {
      this.canvas.setPointerCapture(event.pointerId);
      this.panFrom = { x: event.clientX, y: event.clientY, ...this.window };
    }
  }

  private pointerMove(event: PointerEvent): void {
    if (this.panFrom !== null && (event.buttons & 6) !== 0) {
      const from = this.panFrom;
      const du = (this.reversedX ? 1 : -1) * (event.clientX - from.x) / this.plot.w * (from.u1 - from.u0);
      const dv = -(event.clientY - from.y) / this.plot.h * (from.v1 - from.v0);
      this.setWindow(from.u0 + du, from.u1 + du, from.v0 + dv, from.v1 + dv);
      return;
    }
    const cell = this.cellUnder(event);
    if (cell === null) {
      this.readoutElement.textContent = "";
      return;
    }
    this.readoutElement.textContent = this.onHover?.(cell.column, cell.row) ?? "";
    if ((event.buttons & 1) !== 0) {
      this.onPick?.(cell.column, cell.row);
    }
  }

  /** With Shift, Ctrl or Cmd held the wheel zooms about the pointer; without, it scrolls the charts. */
  private wheel(event: WheelEvent): void {
    const at = zoomsWith(event) ? this.under(event) : null;
    if (at === null) {
      return;
    }
    event.preventDefault();
    const factor = zoomFactor(event);
    const { u0, u1, v0, v1 } = this.window;
    this.setWindow(at.u - (at.u - u0) * factor, at.u + (u1 - at.u) * factor,
      at.v - (at.v - v0) * factor, at.v + (v1 - at.v) * factor);
  }

  /** Sets the part of the image on screen, kept inside the image and at least two cells wide. */
  private setWindow(u0: number, u1: number, v0: number, v1: number): void {
    const fit = (low: number, high: number, size: number): [number, number] => {
      let span = Math.max(Math.min(2, size), Math.min(size, high - low));
      if (!(span > 0)) {
        span = size;
      }
      const start = Math.max(0, Math.min(size - span, low));
      return [start, start + span];
    };
    [u0, u1] = fit(u0, u1, this.xAxis?.size ?? 1);
    [v0, v1] = fit(v0, v1, this.yAxis?.size ?? 1);
    this.window = { u0, u1, v0, v1 };
    this.draw();
  }
}

function line(context: CanvasRenderingContext2D, x0: number, y0: number, x1: number, y1: number): void {
  context.beginPath();
  context.moveTo(x0, y0);
  context.lineTo(x1, y1);
  context.stroke();
}

/**
 * An arrow at `at` pointing towards `target` (off screen), with `text` beside it on the side away from
 * the edge: dark under bright, so that it shows over any colour.
 */
function paintPointer(context: CanvasRenderingContext2D, at: { x: number; y: number },
  target: { x: number; y: number }, colour: string, text: string): void {
  let ux = target.x - at.x;
  let uy = target.y - at.y;
  const length = Math.hypot(ux, uy) || 1;
  ux /= length;
  uy /= length;
  const [half, wide] = [9, 8];
  context.beginPath();
  context.moveTo(at.x + ux * half, at.y + uy * half);
  context.lineTo(at.x - ux * half - uy * wide, at.y - uy * half + ux * wide);
  context.lineTo(at.x - ux * half + uy * wide, at.y - uy * half - ux * wide);
  context.closePath();
  context.lineWidth = 3;
  context.strokeStyle = "#000000";
  context.stroke();
  context.fillStyle = colour;
  context.fill();
  if (!text) {
    return;
  }
  // Beside the arrow, on its inner side: left of an arrow pointing right, below one pointing up.
  context.font = FONT;
  context.textAlign = ux > 0.5 ? "right" : ux < -0.5 ? "left" : "center";
  context.textBaseline = uy > 0.5 ? "bottom" : uy < -0.5 ? "top" : "middle";
  const x = at.x - ux * (half + 5);
  const y = at.y - uy * (half + 5);
  context.lineWidth = 3;
  context.strokeStyle = "#000000";
  context.strokeText(text, x, y);
  context.fillStyle = colour;
  context.fillText(text, x, y);
}

function wrapText(context: CanvasRenderingContext2D, text: string, x: number, y: number, width: number): void {
  const lines: string[] = [];
  let current = "";
  for (const word of text.split(/\s+/)) {
    const longer = current ? `${current} ${word}` : word;
    if (current && context.measureText(longer).width > width) {
      lines.push(current);
      current = word;
    } else {
      current = longer;
    }
  }
  lines.push(current);
  lines.forEach((part, number) => context.fillText(part, x, y + (number - (lines.length - 1) / 2) * 16));
}

/** The scale as a bar, highest value at the top, with its marks labelled. */
export function paintLegend(context: CanvasRenderingContext2D, legend: Legend, bar: Rect): void {
  for (let row = 0; row < bar.h; row++) {
    const [r, g, b] = legend.colourAt(1 - (row + 0.5) / bar.h);
    context.fillStyle = `rgb(${r},${g},${b})`;
    context.fillRect(bar.x, bar.y + row, bar.w, 1);
  }
  context.strokeStyle = GRID;
  context.strokeRect(bar.x + 0.5, bar.y + 0.5, bar.w - 1, bar.h - 1);
  context.fillStyle = TEXT;
  context.textAlign = "left";
  context.textBaseline = "bottom";
  context.fillText(legend.unit, bar.x, bar.y - 8);
  context.textBaseline = "middle";
  let lastY = Infinity;
  for (const value of [...legend.marks].sort((a, b) => a - b)) {
    const y = bar.y + (1 - (value - legend.low) / (legend.high - legend.low)) * bar.h;
    if (lastY - y < 13) {
      continue;  // too close to the mark below to label both
    }
    lastY = y;
    line(context, bar.x + bar.w, y, bar.x + bar.w + 3, y);
    context.fillText(tickLabel(value, legend.marks), bar.x + bar.w + 5, y);
  }
}
