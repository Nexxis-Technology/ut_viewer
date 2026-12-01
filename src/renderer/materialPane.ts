// The material in 3D: a solid built from the map (material.ts), lit so that its shape reads, which
// can be cut along the scan and index axes to show the wall in cross-section. It is drawn from the
// map's cells alone, so it follows a scan as the C-scan does, and shows where the probe is now.

import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";

import type { MapCells } from "../api/types.ts";
import { el, fmt, zoomButtons, zoomFactor, zoomsWith } from "./dom.ts";
import { INDEX_COLOUR, SCAN_COLOUR } from "./imagePane.ts";
import { buildMaterial } from "./material.ts";
import { marker3d } from "./probeMarker.ts";
import type { ProbeSpan } from "./probeMarker.ts";
import { placeLabel } from "./sceneLabel.ts";

/** The most columns drawn; a larger map is reduced, and the pane says so. */
const MAX_COLUMNS = 250_000;

export class MaterialPane {
  readonly element: HTMLElement;
  /** Called with the cell the user clicked on the scan surface. */
  onPick: ((i: number, j: number) => void) | null = null;

  private readonly holder = el("div", { class: "body" });
  private readonly overlay = el("div", { class: "overlay" });
  private readonly noteElement = el("span", { class: "note" });
  private readonly controlsElement = el("div", { class: "strip" });
  private readonly surface = el("input", { type: "checkbox" });
  private readonly sliders: Record<"x0" | "x1" | "y0" | "y1", HTMLInputElement>;
  private readonly cropText = { x: el("span", { class: "shown" }), y: el("span", { class: "shown" }) };
  private readonly zoom = zoomButtons(() => this.zoomBy(1.25), () => this.look("scan"), () => this.zoomBy(1 / 1.25));
  private readonly renderer: THREE.WebGLRenderer | null;
  private readonly scene = new THREE.Scene();
  private readonly camera = new THREE.PerspectiveCamera(32, 1, 0.1, 10000);
  private readonly controls: OrbitControls | null;
  private readonly solid: THREE.Mesh<THREE.BufferGeometry, THREE.MeshLambertMaterial>;
  private readonly outline: THREE.LineSegments;
  private readonly cursorLines: THREE.LineSegments;
  private readonly probeLine: THREE.LineSegments;
  private readonly probeHead: THREE.Mesh;
  /** How far past the map's edge the probe is, beside the arrow pointing to it. */
  private readonly probeLabel = el("div", { class: "probe-label" });
  private probe: ProbeSpan | null = null;
  private probeArrow: { from: THREE.Vector3; tip: THREE.Vector3 } | null = null;
  private cells: MapCells | null = null;
  private colourOf: ((cell: number) => [number, number, number]) | null = null;
  private noValue: [number, number, number] = [96, 100, 110];
  private missed: [number, number, number] = [255, 43, 214];
  private grid = "";
  private depthScale = 1;
  private deepestMm = 0;
  private cursor: { i: number; j: number } | null = null;
  private shown = false;
  private stale = false;
  private framed = false;
  private pending = false;
  /** Why 3D drawing is not available here; empty when it is. */
  readonly unavailable: string;

  constructor() {
    const slider = () => el("input", { type: "range", min: "0", max: "1", step: "1" });
    this.sliders = { x0: slider(), x1: slider(), y0: slider(), y1: slider() };
    this.surface.checked = true;
    const scanSide = el("button", { title: "Look at the scan surface" }, "Scan side");
    const farSide = el("button", { title: "Look at the far surface, from underneath" }, "Far side");
    scanSide.addEventListener("click", () => this.look("scan"));
    farSide.addEventListener("click", () => this.look("far"));
    this.surface.addEventListener("change", () => this.rebuild());
    for (const input of Object.values(this.sliders)) {
      input.addEventListener("input", () => this.cropped(input));
    }
    this.controlsElement.append(
      el("label", { title: "Cut the solid along the scan axis: only this part of it is drawn" },
        "Scan from", this.sliders.x0, "to", this.sliders.x1, this.cropText.x),
      el("label", { title: "Cut the solid along the index axis: only this part of it is drawn" },
        "Index from", this.sliders.y0, "to", this.sliders.y1, this.cropText.y),
      el("label", { title: "Without the scan surface the far surface can be seen from above" },
        this.surface, "Scan surface"),
      scanSide, farSide);
    this.zoom.label.textContent = "Fit";
    this.zoom.label.title = "Back to the whole solid, seen from the scan side";
    this.element = el("section", { class: "pane" },
      el("header", {}, el("span", { class: "title" }, "Material"), this.noteElement, el("span", { class: "spacer" }),
        this.zoom.element),
      el("div", { class: "stacked" }, this.controlsElement, this.holder));
    this.holder.append(this.overlay, this.probeLabel);
    this.probeLabel.style.display = "none";

    this.solid = new THREE.Mesh(new THREE.BufferGeometry(),
      new THREE.MeshLambertMaterial({ vertexColors: true, side: THREE.DoubleSide }));
    this.outline = new THREE.LineSegments(new THREE.BufferGeometry(), new THREE.LineBasicMaterial({ color: 0x55606f }));
    this.cursorLines = new THREE.LineSegments(new THREE.BufferGeometry(),
      new THREE.LineBasicMaterial({ vertexColors: true, depthTest: false, transparent: true }));
    this.cursorLines.renderOrder = 2;
    this.probeLine = new THREE.LineSegments(new THREE.BufferGeometry(),
      new THREE.LineBasicMaterial({ color: 0xffffff, depthTest: false, transparent: true }));
    this.probeLine.renderOrder = 4;
    this.probeHead = new THREE.Mesh(new THREE.BufferGeometry(), new THREE.MeshBasicMaterial({ color: 0xffffff,
      side: THREE.DoubleSide, depthTest: false, transparent: true }));
    this.probeHead.renderOrder = 4;
    this.probeHead.frustumCulled = false;
    this.probeLine.add(this.probeHead);  // shown and hidden with the line it heads
    for (const object of [this.solid, this.outline, this.cursorLines, this.probeLine]) {
      object.frustumCulled = false;
      object.visible = false;
      this.scene.add(object);
    }
    // The light travels with the camera, so that whichever side is looked at is lit.
    const lamp = new THREE.DirectionalLight(0xffffff, 2.2);
    lamp.position.set(0.4, 0.8, 1);
    this.camera.add(lamp);
    this.scene.add(this.camera, new THREE.AmbientLight(0xffffff, 1.3));
    this.scene.background = new THREE.Color(0x0b0d10);

    let renderer: THREE.WebGLRenderer | null = null;
    let unavailable = "";
    try {
      renderer = new THREE.WebGLRenderer({ antialias: true });
    } catch (error) {
      unavailable = `The 3D view could not start: ${error instanceof Error ? error.message : String(error)}`;
    }
    this.renderer = renderer;
    this.unavailable = unavailable;
    if (renderer === null) {
      this.controls = null;
      this.setMessage(unavailable);
      return;
    }
    renderer.setPixelRatio(window.devicePixelRatio || 1);
    this.holder.prepend(renderer.domElement);
    this.controls = new OrbitControls(this.camera, renderer.domElement);
    this.controls.enableZoom = false;  // the wheel zooms only with Shift, Ctrl or Cmd, as on every chart
    this.controls.addEventListener("change", () => this.draw());
    this.holder.addEventListener("wheel", (event) => {
      if (zoomsWith(event)) {
        event.preventDefault();
        this.zoomBy(zoomFactor(event));
      }
    }, { passive: false });
    // A click that was not a drag picks the cell under the pointer on the scan surface.
    let pressed: { x: number; y: number } | null = null;
    renderer.domElement.addEventListener("pointerdown", (event) => { pressed = { x: event.clientX, y: event.clientY }; });
    renderer.domElement.addEventListener("pointerup", (event) => {
      if (pressed !== null && Math.hypot(event.clientX - pressed.x, event.clientY - pressed.y) < 4) {
        this.pick(event);
      }
      pressed = null;
    });
    new ResizeObserver(() => this.draw()).observe(this.holder);
  }

  /** Text over the view: why there is nothing to see. Empty to remove it. */
  setMessage(text: string): void {
    this.overlay.textContent = text;
    this.overlay.style.display = text ? "" : "none";
  }

  /**
   * The map to build the solid from, and the colour of each of its cells that has a value (as the
   * C-scan colours it); null for none. The solid is built when the pane is on screen.
   */
  setMap(cells: MapCells | null, colourOf: ((cell: number) => [number, number, number]) | null,
    noValue: [number, number, number], missed: [number, number, number]): void {
    this.cells = cells;
    this.colourOf = colourOf;
    this.noValue = noValue;
    this.missed = missed;
    const definition = cells?.definition;
    const grid = definition ? `${definition.id}/${definition.x_size}/${definition.y_size}` : "";
    if (grid !== this.grid) {
      // Another grid: all of it is shown again, from the scan side.
      this.grid = grid;
      this.framed = false;
      const x = String(definition?.x_size ?? 1);
      const y = String(definition?.y_size ?? 1);
      Object.assign(this.sliders.x0, { max: x, value: "0" });
      Object.assign(this.sliders.x1, { max: x, value: x });
      Object.assign(this.sliders.y0, { max: y, value: "0" });
      Object.assign(this.sliders.y1, { max: y, value: y });
    }
    this.stale = true;
    this.refresh();
  }

  /** Whether the pane is on screen. Off screen it builds nothing; what changed meanwhile is built when it is shown. */
  setShown(shown: boolean): void {
    this.shown = shown;
    this.refresh();
  }

  setDepthScale(scale: number): void {
    this.depthScale = scale;
    this.place();
    this.draw();
  }

  setCursor(cursor: { i: number; j: number } | null): void {
    this.cursor = cursor;
    this.placeCursor();
    this.draw();
  }

  /**
   * Where the probe is on the scan surface, in millimetres; null for none. Drawn on the surface across its
   * footprint, or past the map's edge as an arrow pointing to it.
   */
  setProbe(probe: ProbeSpan | null): void {
    this.probe = probe;
    this.placeProbe();
    this.draw();
  }

  /** For the check: what the solid is made of now. */
  describe(): Record<string, unknown> {
    return { note: this.noteElement.textContent, crop: this.crop(), surface: this.surface.checked,
      triangles: (this.solid.geometry.getIndex()?.count ?? 0) / 3, visible: this.solid.visible,
      probe: this.probeLine.visible ? { pointing: this.probeArrow !== null, text: this.probeLabel.textContent } : null };
  }

  /** For the check: cut the solid as the sliders would, and show or hide the scan surface. */
  cut(crop: Partial<{ x0: number; x1: number; y0: number; y1: number }>, surface?: boolean): void {
    for (const [name, value] of Object.entries(crop)) {
      this.sliders[name as "x0"].value = String(value);
    }
    if (surface !== undefined) {
      this.surface.checked = surface;
    }
    this.rebuild();
  }

  /** Looks at the whole solid from the scan side or, from underneath, at its far side. */
  look(side: "scan" | "far"): void {
    if (this.controls === null || this.cells === null) {
      return;
    }
    const box = new THREE.Box3().setFromObject(this.outline);
    const centre = box.getCenter(new THREE.Vector3());
    const size = box.getSize(new THREE.Vector3());
    const reach = Math.max(size.x, size.y, size.z, 1);
    const distance = 0.5 * size.length() / Math.tan(THREE.MathUtils.degToRad(this.camera.fov / 2)) * 1.05;
    this.camera.near = reach / 1000;
    this.camera.far = reach * 100;
    this.camera.updateProjectionMatrix();
    this.camera.position.set(centre.x - distance * 0.45, centre.y + distance * (side === "scan" ? 0.55 : -0.55),
      centre.z + distance * 0.7);
    this.controls.target.copy(centre);
    this.controls.update();
    this.draw();
  }

  zoomBy(factor: number): void {
    if (this.controls === null) {
      return;
    }
    const target = this.controls.target;
    this.camera.position.sub(target).multiplyScalar(factor).add(target);
    this.controls.update();
    this.draw();
  }

  // -- building ----------------------------------------------------------------------------------
  private crop(): { x0: number; x1: number; y0: number; y1: number } {
    return { x0: Number(this.sliders.x0.value), x1: Number(this.sliders.x1.value), y0: Number(this.sliders.y0.value),
      y1: Number(this.sliders.y1.value) };
  }

  /** A slider moved: the two ends of a cut never cross, and at least one cell stays between them. */
  private cropped(moved: HTMLInputElement): void {
    for (const [low, high] of [[this.sliders.x0, this.sliders.x1], [this.sliders.y0, this.sliders.y1]]) {
      if (Number(low.value) >= Number(high.value)) {
        if (moved === low) {
          low.value = String(Number(high.value) - 1);
        } else {
          high.value = String(Number(low.value) + 1);
        }
      }
    }
    this.rebuild();
  }

  private rebuild(): void {
    this.stale = true;
    this.refresh();
  }

  /** Builds the solid when it is out of date and on screen; at most once a frame. */
  private refresh(): void {
    if (!this.stale || !this.shown || this.pending) {
      return;
    }
    this.pending = true;
    requestAnimationFrame(() => {
      this.pending = false;
      if (this.stale && this.shown) {
        this.stale = false;
        this.build();
      }
      this.paint();
    });
  }

  private build(): void {
    const cells = this.cells;
    const definition = cells?.definition;
    const crop = this.crop();
    if (definition) {
      const mm = (cell: number, origin: number, spacing: number) => fmt(origin + (cell - 0.5) * spacing, 1);
      this.cropText.x.textContent = `${mm(crop.x0, definition.x_origin_mm, definition.x_spacing_mm)} to ` +
        `${mm(crop.x1, definition.x_origin_mm, definition.x_spacing_mm)} mm`;
      this.cropText.y.textContent = `${mm(crop.y0, definition.y_origin_mm, definition.y_spacing_mm)} to ` +
        `${mm(crop.y1, definition.y_origin_mm, definition.y_spacing_mm)} mm`;
    }
    if (this.renderer === null) {
      return;
    }
    if (!cells || !definition || this.colourOf === null) {
      for (const object of [this.solid, this.outline, this.cursorLines, this.probeLine]) {
        object.visible = false;
      }
      this.noteElement.textContent = "";
      return;
    }
    const mesh = buildMaterial({
      xSize: definition.x_size, ySize: definition.y_size, thicknessMm: cells.thicknessMm, state: cells.state,
      coverage: cells.coverage, crop, showSurface: this.surface.checked, colourOf: this.colourOf,
      noValue: this.noValue, missed: this.missed, maxColumns: MAX_COLUMNS,
    });
    this.deepestMm = mesh.deepestMm;
    this.solid.geometry.dispose();
    this.solid.geometry = new THREE.BufferGeometry()
      .setAttribute("position", new THREE.BufferAttribute(mesh.positions, 3))
      .setAttribute("normal", new THREE.BufferAttribute(mesh.normals, 3))
      .setAttribute("color", new THREE.BufferAttribute(mesh.colours, 3))
      .setIndex(new THREE.BufferAttribute(mesh.indices, 1));
    this.solid.visible = mesh.columns + mesh.marked > 0;
    this.outline.visible = true;
    this.noteElement.textContent = mesh.columns === 0 ? "" :
      `${mesh.columns} columns, up to ${fmt(mesh.deepestMm, 2)} mm thick` + (mesh.reducedBy === 1 ? "" :
        `; drawn 1 for every ${mesh.reducedBy} x ${mesh.reducedBy} cells, each the thinnest of them`);
    this.setMessage(mesh.columns + mesh.marked > 0 ? "" :
      "There is no material to draw: no cell of this part of the map has a thickness.");
    this.place();
    if (!this.framed) {
      this.framed = true;
      this.look("scan");
    }
  }

  /**
   * Puts the solid in the scene. It is built in cells along the scan and index axes and in
   * millimetres down; here those become millimetres on the surface, with the depth stretched.
   */
  private place(): void {
    const definition = this.cells?.definition;
    if (!definition) {
      return;
    }
    const scale = new THREE.Vector3(definition.x_spacing_mm, this.depthScale, definition.y_spacing_mm);
    const origin = new THREE.Vector3(definition.x_origin_mm - definition.x_spacing_mm / 2, 0,
      definition.y_origin_mm - definition.y_spacing_mm / 2);
    this.solid.scale.copy(scale);
    this.solid.position.copy(origin);
    // The box the whole map would fill, as deep as its thickest column.
    const deep = Math.max(this.deepestMm, 1) * this.depthScale;
    const box = new THREE.BoxGeometry(definition.x_size * definition.x_spacing_mm, deep,
      definition.y_size * definition.y_spacing_mm);
    this.outline.geometry.dispose();
    this.outline.geometry = new THREE.EdgesGeometry(box);
    box.dispose();
    this.outline.position.set(origin.x + definition.x_size * definition.x_spacing_mm / 2, -deep / 2,
      origin.z + definition.y_size * definition.y_spacing_mm / 2);
    this.placeCursor();
    this.placeProbe();
  }

  /** The probe on the scan surface (height 0), over the whole map whatever part of it is cut away. */
  private placeProbe(): void {
    const definition = this.cells?.definition;
    const probe = this.probe;
    this.probeLine.visible = Boolean(definition && probe && this.outline.visible);
    this.probeArrow = null;
    if (!definition || !probe) {
      return;
    }
    const scanLow = definition.x_origin_mm - definition.x_spacing_mm / 2;
    const indexLow = definition.y_origin_mm - definition.y_spacing_mm / 2;
    const bounds = { scanLow, scanHigh: scanLow + definition.x_size * definition.x_spacing_mm, indexLow,
      indexHigh: indexLow + definition.y_size * definition.y_spacing_mm };
    const across = Math.max(bounds.scanHigh - bounds.scanLow, bounds.indexHigh - bounds.indexLow);
    const marker = marker3d(probe, bounds, 0, across * 0.03, across * 0.12);
    this.probeLine.geometry.dispose();
    this.probeLine.geometry = new THREE.BufferGeometry()
      .setAttribute("position", new THREE.Float32BufferAttribute(marker.points, 3));
    this.probeHead.geometry.dispose();
    this.probeHead.geometry = new THREE.BufferGeometry()
      .setAttribute("position", new THREE.Float32BufferAttribute(marker.head, 3));
    this.probeArrow = marker.from && marker.tip ?
      { from: new THREE.Vector3(...marker.from), tip: new THREE.Vector3(...marker.tip) } : null;
    this.probeLabel.textContent = marker.text;
  }

  private placeCursor(): void {
    const definition = this.cells?.definition;
    const cursor = this.cursor;
    this.cursorLines.visible = Boolean(definition && cursor && this.outline.visible);
    if (!definition || !cursor) {
      return;
    }
    const x = definition.x_origin_mm + cursor.i * definition.x_spacing_mm;
    const z = definition.y_origin_mm + cursor.j * definition.y_spacing_mm;
    const xLow = definition.x_origin_mm - definition.x_spacing_mm / 2;
    const xHigh = xLow + definition.x_size * definition.x_spacing_mm;
    const zLow = definition.y_origin_mm - definition.y_spacing_mm / 2;
    const zHigh = zLow + definition.y_size * definition.y_spacing_mm;
    const deep = Math.max(this.deepestMm, 1) * this.depthScale;
    const points = [x, 0, zLow, x, 0, zHigh, xLow, 0, z, xHigh, 0, z, x, 0, z, x, -deep, z];
    const colours: number[] = [];
    for (const colour of [SCAN_COLOUR, INDEX_COLOUR, "#ffffff"]) {
      const rgb = new THREE.Color(colour);
      colours.push(rgb.r, rgb.g, rgb.b, rgb.r, rgb.g, rgb.b);
    }
    this.cursorLines.geometry.dispose();
    this.cursorLines.geometry = new THREE.BufferGeometry()
      .setAttribute("position", new THREE.Float32BufferAttribute(points, 3))
      .setAttribute("color", new THREE.Float32BufferAttribute(colours, 3));
  }

  /** The cell under the pointer where its ray meets the scan surface. */
  private pick(event: PointerEvent): void {
    const definition = this.cells?.definition;
    if (!definition || this.renderer === null) {
      return;
    }
    const bounds = this.renderer.domElement.getBoundingClientRect();
    const ray = new THREE.Raycaster();
    ray.setFromCamera(new THREE.Vector2((event.clientX - bounds.left) / bounds.width * 2 - 1,
      -((event.clientY - bounds.top) / bounds.height) * 2 + 1), this.camera);
    const point = ray.ray.intersectPlane(new THREE.Plane(new THREE.Vector3(0, 1, 0), 0), new THREE.Vector3());
    if (point === null) {
      return;
    }
    const i = Math.round((point.x - definition.x_origin_mm) / definition.x_spacing_mm);
    const j = Math.round((point.z - definition.y_origin_mm) / definition.y_spacing_mm);
    if (i >= 0 && i < definition.x_size && j >= 0 && j < definition.y_size) {
      this.onPick?.(i, j);
    }
  }

  private draw(): void {
    if (this.renderer !== null && this.shown && !this.pending) {
      this.pending = true;
      requestAnimationFrame(() => {
        this.pending = false;
        if (this.stale && this.shown) {
          this.stale = false;
          this.build();
        }
        this.paint();
      });
    }
  }

  private paint(): void {
    const renderer = this.renderer;
    const width = this.holder.clientWidth;
    const height = this.holder.clientHeight;
    if (renderer === null || width < 2 || height < 2) {
      return;
    }
    const size = renderer.getSize(new THREE.Vector2());
    if (size.x !== width || size.y !== height) {
      renderer.setSize(width, height, false);
      renderer.domElement.style.width = `${width}px`;
      renderer.domElement.style.height = `${height}px`;
      this.camera.aspect = width / height;
      this.camera.updateProjectionMatrix();
    }
    renderer.render(this.scene, this.camera);
    placeLabel(this.probeLabel, this.probeLine.visible ? this.probeArrow : null, this.camera, width, height);
  }
}
