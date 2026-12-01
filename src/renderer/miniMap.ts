// A small C-scan laid over a maximised B-scan or A-scan, so that what fills the screen can still
// be placed on the map: it shows the cursor, and a click in it moves the cursor. It can be dragged
// by its title to wherever it hides least.

import { el } from "./dom.ts";
import { INDEX_COLOUR, SCAN_COLOUR } from "./imagePane.ts";
import type { Raster } from "./raster.ts";

const WIDTH = 220;

export class MiniMap {
  readonly element: HTMLElement;
  /** Called with the cell the user clicked or dragged to. */
  onPick: ((column: number, row: number) => void) | null = null;

  private readonly canvas = el("canvas");
  private raster: Raster | null = null;
  private height = 120;
  private cursor: { column: number; row: number } | null = null;
  private pending = false;

  constructor() {
    const grip = el("div", { class: "grip", title: "Drag to move" }, "C-scan");
    this.canvas.title = "Click to move the cursor";
    this.element = el("div", { class: "minimap" }, grip, this.canvas);
    // Dragged by its title, within the area it lies over.
    let from: { x: number; y: number; left: number; top: number } | null = null;
    grip.addEventListener("pointerdown", (event) => {
      grip.setPointerCapture(event.pointerId);
      from = { x: event.clientX, y: event.clientY, left: this.element.offsetLeft, top: this.element.offsetTop };
    });
    grip.addEventListener("pointermove", (event) => {
      const area = this.element.offsetParent;
      if (from === null || area === null || (event.buttons & 1) === 0) {
        return;
      }
      const left = Math.max(0, Math.min(area.clientWidth - this.element.offsetWidth, from.left + event.clientX - from.x));
      const top = Math.max(0, Math.min(area.clientHeight - this.element.offsetHeight, from.top + event.clientY - from.y));
      Object.assign(this.element.style, { left: `${left}px`, top: `${top}px`, right: "auto", bottom: "auto" });
    });
    grip.addEventListener("pointerup", () => { from = null; });
    const pick = (event: PointerEvent) => {
      if (this.raster === null || (event.buttons & 1) === 0) {
        return;
      }
      const bounds = this.canvas.getBoundingClientRect();
      const column = Math.floor((event.clientX - bounds.left) / bounds.width * this.raster.width);
      const row = Math.floor((event.clientY - bounds.top) / bounds.height * this.raster.height);
      this.onPick?.(Math.max(0, Math.min(this.raster.width - 1, column)),
        Math.max(0, Math.min(this.raster.height - 1, row)));
    };
    this.canvas.addEventListener("pointerdown", (event) => {
      this.canvas.setPointerCapture(event.pointerId);
      pick(event);
    });
    this.canvas.addEventListener("pointermove", pick);
  }

  /** The map's picture, and how tall it is for its width (its index extent over its scan extent). */
  setMap(raster: Raster | null, aspect = 0.5): void {
    this.raster = raster;
    this.height = Math.round(Math.max(60, Math.min(160, WIDTH * aspect)));
    this.draw();
  }

  setCursor(column: number | null, row: number | null): void {
    this.cursor = column === null || row === null ? null : { column, row };
    this.draw();
  }

  setShown(shown: boolean): void {
    this.element.classList.toggle("shown", shown);
    this.draw();
  }

  private draw(): void {
    if (this.pending) {
      return;
    }
    this.pending = true;
    requestAnimationFrame(() => {
      this.pending = false;
      const raster = this.raster;
      if (raster === null || !this.element.classList.contains("shown")) {
        return;
      }
      const ratio = window.devicePixelRatio || 1;
      const width = Math.round(WIDTH * ratio);
      const height = Math.round(this.height * ratio);
      this.canvas.style.width = `${WIDTH}px`;
      this.canvas.style.height = `${this.height}px`;
      this.canvas.width = width;
      this.canvas.height = height;
      const context = this.canvas.getContext("2d")!;
      context.fillStyle = "#0b0d10";
      context.fillRect(0, 0, width, height);
      // The picture is laid over the background, so that cells nothing measured stay dark.
      const picture = document.createElement("canvas");
      picture.width = width;
      picture.height = height;
      picture.getContext("2d")!.putImageData(raster.render(0, raster.width, 0, raster.height, width, height), 0, 0);
      context.drawImage(picture, 0, 0);
      if (this.cursor !== null) {
        const x = (this.cursor.column + 0.5) / raster.width * width;
        const y = (this.cursor.row + 0.5) / raster.height * height;
        // Each line over a darker, wider one, so that it shows on any colour of the map.
        for (const [colour, thickness] of [["rgb(0 0 0 / 0.55)", 3], [null, 1]] as const) {
          context.lineWidth = Math.max(1, ratio) * thickness;
          context.strokeStyle = colour ?? SCAN_COLOUR;
          context.beginPath();
          context.moveTo(x, 0);
          context.lineTo(x, height);
          context.stroke();
          context.strokeStyle = colour ?? INDEX_COLOUR;
          context.beginPath();
          context.moveTo(0, y);
          context.lineTo(width, y);
          context.stroke();
        }
      }
    });
  }
}
