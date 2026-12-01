// The 3D view: one detail level of a view's volume, drawn by marching rays through it on the
// graphics card. Cells without an A-scan are not drawn at all, and the amplitude scale is the
// absolute one the slices use.

import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";

import type { LevelSize, VolumeBlock } from "../api/types.ts";
import { el, zoomButtons, zoomFactor, zoomsWith } from "./dom.ts";
import { DEPTH_COLOUR, INDEX_COLOUR, SCAN_COLOUR } from "./imagePane.ts";
import { marker3d } from "./probeMarker.ts";
import type { ProbeSpan } from "./probeMarker.ts";
import { placeLabel } from "./sceneLabel.ts";
import { rampColour } from "./scales.ts";

/** Where a volume sits, in millimetres: scan along x, index along y, depth into the material. */
export interface VolumeFrame {
  scanLow: number;
  scanHigh: number;
  indexLow: number;
  indexHigh: number;
  depthLow: number;
  depthHigh: number;
}

export interface VolumeOptions {
  /** "composite" blends what the ray passes through; "maximum" shows the strongest amplitude on it. */
  mode: "composite" | "maximum";
  /** How opaque a full-scale amplitude is, 0 to 1 (composite only). */
  opacity: number;
  /** Amplitudes below this, in percent, are not drawn. */
  thresholdPercent: number;
  /** How much the depth axis is stretched on screen. */
  depthScale: number;
}

const VERTEX = /* glsl */ `
out vec3 vOrigin;
out vec3 vDirection;
void main() {
  vOrigin = (inverse(modelMatrix) * vec4(cameraPosition, 1.0)).xyz;
  vDirection = position - vOrigin;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}`;

// The box is a unit cube about the origin: x is scan, y is depth (its top face is the surface) and
// z is index. The volume texture is [depth, index, scan] and the filled texture [index, scan].
const FRAGMENT = /* glsl */ `
precision highp float;
precision highp sampler3D;
uniform sampler3D uVolume;
uniform sampler2D uFilled;
uniform sampler2D uRamp;
uniform vec3 uSize;
uniform float uLow;
uniform float uHigh;
uniform float uThreshold;
uniform float uOpacity;
uniform int uMode;
uniform int uSteps;
in vec3 vOrigin;
in vec3 vDirection;
layout(location = 0) out highp vec4 fragmentColour;

vec2 hitBox(vec3 origin, vec3 direction) {
  vec3 inverseDirection = 1.0 / direction;
  vec3 a = (vec3(-0.5) - origin) * inverseDirection;
  vec3 b = (vec3(0.5) - origin) * inverseDirection;
  vec3 nearest = min(a, b);
  vec3 farthest = max(a, b);
  return vec2(max(max(nearest.x, nearest.y), nearest.z), min(min(farthest.x, farthest.y), farthest.z));
}

void main() {
  vec3 direction = normalize(vDirection);
  vec2 bounds = hitBox(vOrigin, direction);
  bounds.x = max(bounds.x, 0.0);
  if (bounds.x >= bounds.y) {
    discard;
  }
  float stride = (bounds.y - bounds.x) / float(uSteps);
  vec3 point = vOrigin + (bounds.x + 0.5 * stride) * direction;
  float correction = 300.0 / float(uSteps);
  vec4 colour = vec4(0.0);
  float strongest = -1.0;
  for (int step = 0; step < uSteps; step++) {
    vec3 place = clamp(point + 0.5, 0.0, 0.999999);
    // A cell is one colour across: sample at its centre, and only along the depth in between.
    float scan = (floor(place.x * uSize.x) + 0.5) / uSize.x;
    float index = (floor(place.z * uSize.y) + 0.5) / uSize.y;
    // The filled flags are bytes of 0 and 1, so a filled cell reads as 1 / 255.
    if (texture(uFilled, vec2(index, scan)).r > 0.0) {
      float percent = texture(uVolume, vec3(1.0 - place.y, index, scan)).r * 100.0;
      if (percent >= uThreshold) {
        if (uMode == 1) {
          strongest = max(strongest, percent);
        } else {
          float level = clamp((percent - uLow) / (uHigh - uLow), 0.0, 1.0);
          float alpha = 1.0 - pow(1.0 - min(uOpacity * level, 0.999), correction);
          colour.rgb += (1.0 - colour.a) * alpha * texture(uRamp, vec2(level, 0.5)).rgb;
          colour.a += (1.0 - colour.a) * alpha;
          if (colour.a > 0.98) {
            break;
          }
        }
      }
    }
    point += stride * direction;
  }
  if (uMode == 1 && strongest >= 0.0) {
    float level = clamp((strongest - uLow) / (uHigh - uLow), 0.0, 1.0);
    colour = vec4(texture(uRamp, vec2(level, 0.5)).rgb, 1.0);
  }
  if (colour.a <= 0.0) {
    discard;
  }
  fragmentColour = colour;
}`;

export class VolumePane {
  readonly element: HTMLElement;
  /** Where the pane puts its controls, in its header. */
  readonly headerTools = el("span", { class: "tools" });

  private readonly zoom = zoomButtons(() => this.zoomBy(1.25), () => this.resetCamera(), () => this.zoomBy(1 / 1.25));
  private readonly holder = el("div", { class: "body" });
  private readonly overlay = el("div", { class: "overlay" });
  private readonly noteElement = el("span", { class: "note" });
  private readonly renderer: THREE.WebGLRenderer | null;
  private readonly scene = new THREE.Scene();
  private readonly camera = new THREE.PerspectiveCamera(32, 1, 0.1, 10000);
  private readonly controls: OrbitControls | null;
  private readonly box: THREE.Mesh<THREE.BoxGeometry, THREE.ShaderMaterial>;
  private readonly outline: THREE.LineSegments;
  private readonly cursorLines: THREE.LineSegments;
  private readonly probeLine: THREE.LineSegments;
  private readonly probeHead: THREE.Mesh;
  private probe: ProbeSpan | null = null;
  /** How far past the volume's edge the probe is, beside the arrow pointing to it. */
  private readonly probeLabel = el("div", { class: "probe-label" });
  private probeArrow: { from: THREE.Vector3; tip: THREE.Vector3 } | null = null;
  private readonly labels: THREE.Sprite[] = [];
  private volumeTexture: THREE.Data3DTexture | null = null;
  private filledTexture: THREE.DataTexture | null = null;
  private values: Uint8Array | null = null;
  private filled: Uint8Array | null = null;
  private level: LevelSize | null = null;
  /** A level being loaded while another stays on screen: `write` fills it, `present` shows it. */
  private next: { level: LevelSize; values: Uint8Array; filled: Uint8Array } | null = null;
  private frame: VolumeFrame | null = null;
  private options: VolumeOptions = { mode: "composite", opacity: 0.5, thresholdPercent: 10, depthScale: 1 };
  private cursor: { scan: number; index: number; depth: number } | null = null;
  private pending = false;
  /** Why 3D drawing is not available here; empty when it is. */
  readonly unavailable: string;

  constructor() {
    this.element = el("section", { class: "pane" },
      el("header", {}, el("span", { class: "title" }, "Volume"), this.noteElement, this.headerTools,
        el("span", { class: "spacer" }), this.zoom.element),
      this.holder);
    this.holder.append(this.overlay, this.probeLabel);
    this.probeLabel.style.display = "none";

    const ramp = new Uint8Array(256 * 4);
    for (let n = 0; n < 256; n++) {
      ramp.set([...rampColour(n / 255), 255], n * 4);
    }
    const rampTexture = new THREE.DataTexture(ramp, 256, 1, THREE.RGBAFormat, THREE.UnsignedByteType);
    rampTexture.minFilter = rampTexture.magFilter = THREE.LinearFilter;
    rampTexture.needsUpdate = true;

    this.box = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: VERTEX,
      fragmentShader: FRAGMENT,
      side: THREE.BackSide,
      transparent: true,
      premultipliedAlpha: true,
      depthWrite: false,
      uniforms: {
        uVolume: { value: null }, uFilled: { value: null }, uRamp: { value: rampTexture },
        uSize: { value: new THREE.Vector3(1, 1, 1) }, uLow: { value: 0 }, uHigh: { value: 100 },
        uThreshold: { value: 10 }, uOpacity: { value: 0.5 }, uMode: { value: 0 }, uSteps: { value: 256 },
      },
    }));
    this.box.visible = false;
    this.outline = new THREE.LineSegments(new THREE.EdgesGeometry(new THREE.BoxGeometry(1, 1, 1)),
      new THREE.LineBasicMaterial({ color: 0x55606f }));
    this.outline.visible = false;
    this.cursorLines = new THREE.LineSegments(new THREE.BufferGeometry(),
      new THREE.LineBasicMaterial({ vertexColors: true, depthTest: false, transparent: true }));
    this.cursorLines.renderOrder = 2;
    this.cursorLines.frustumCulled = false;
    this.probeLine = new THREE.LineSegments(new THREE.BufferGeometry(),
      new THREE.LineBasicMaterial({ color: 0xffffff, depthTest: false, transparent: true }));
    this.probeLine.renderOrder = 4;
    this.probeHead = new THREE.Mesh(new THREE.BufferGeometry(), new THREE.MeshBasicMaterial({ color: 0xffffff,
      side: THREE.DoubleSide, depthTest: false, transparent: true }));
    this.probeHead.renderOrder = 4;
    this.probeHead.frustumCulled = false;
    this.probeLine.add(this.probeHead);  // shown and hidden with the line it heads
    this.probeLine.frustumCulled = false;
    this.probeLine.visible = false;
    this.scene.add(this.box, this.outline, this.cursorLines, this.probeLine);
    this.scene.background = new THREE.Color(0x0b0d10);
    for (const text of ["scan (x)", "index (y)", "depth"]) {
      const label = textSprite(text);
      label.visible = false;
      this.labels.push(label);
      this.scene.add(label);
    }

    let renderer: THREE.WebGLRenderer | null = null;
    let unavailable = "";
    try {
      renderer = new THREE.WebGLRenderer({ antialias: true });
      if (!renderer.capabilities.isWebGL2) {
        unavailable = "The 3D view needs WebGL 2, which this computer's graphics do not offer.";
        renderer.dispose();
        renderer = null;
      }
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
    this.controls.addEventListener("change", () => this.draw());
    // The wheel zooms only with Shift, Ctrl or Cmd held; a plain turn is kept from the camera
    // controls, so that it scrolls the charts as it does over any of them.
    this.controls.enableZoom = false;
    this.holder.addEventListener("wheel", (event) => {
      if (zoomsWith(event)) {
        event.preventDefault();
        this.zoomBy(zoomFactor(event));
      }
    }, { passive: false });
    this.zoom.label.textContent = "Fit";
    this.zoom.label.title = "Back to the whole volume, seen as at first";
    new ResizeObserver(() => this.draw()).observe(this.holder);
  }

  /** The largest size a 3D texture may have on this computer. */
  get maximumSize(): number {
    const gl = this.renderer?.getContext() as WebGL2RenderingContext | undefined;
    return gl ? gl.getParameter(gl.MAX_3D_TEXTURE_SIZE) as number : 0;
  }

  setNote(text: string): void {
    this.noteElement.textContent = text;
  }

  /** Text over the view: why there is nothing to see, or what is being done. Empty to remove it. */
  setMessage(text: string): void {
    this.overlay.textContent = text;
    this.overlay.style.display = text ? "" : "none";
  }

  /** Removes the volume: nothing is drawn until `begin`. */
  clear(): void {
    this.next = null;
    this.level = null;
    this.values = null;
    this.filled = null;
    this.box.visible = false;
    this.outline.visible = false;
    this.cursorLines.visible = false;
    this.probeLine.visible = false;
    this.labels.forEach((label) => { label.visible = false; });
    this.volumeTexture?.dispose();
    this.filledTexture?.dispose();
    this.volumeTexture = null;
    this.filledTexture = null;
    this.draw();
  }

  /** Starts an empty volume of one detail level, to be filled with `write`. */
  begin(level: LevelSize, frame: VolumeFrame, resetCamera: boolean): void {
    if (this.renderer === null) {
      return;
    }
    this.clear();
    this.level = level;
    this.frame = frame;
    this.values = new Uint8Array(level.xSize * level.ySize * level.samples);
    this.filled = new Uint8Array(level.xSize * level.ySize);

    this.volumeTexture = new THREE.Data3DTexture(this.values, level.samples, level.ySize, level.xSize);
    this.volumeTexture.format = THREE.RedFormat;
    this.volumeTexture.type = THREE.UnsignedByteType;
    this.volumeTexture.minFilter = this.volumeTexture.magFilter = THREE.LinearFilter;
    this.volumeTexture.unpackAlignment = 1;
    this.filledTexture = new THREE.DataTexture(this.filled, level.ySize, level.xSize, THREE.RedFormat,
      THREE.UnsignedByteType);
    this.filledTexture.minFilter = this.filledTexture.magFilter = THREE.NearestFilter;
    this.filledTexture.unpackAlignment = 1;

    const uniforms = this.box.material.uniforms;
    uniforms.uVolume.value = this.volumeTexture;
    uniforms.uFilled.value = this.filledTexture;
    uniforms.uSize.value.set(level.xSize, level.ySize, level.samples);
    uniforms.uSteps.value = Math.max(64, Math.min(1024, Math.ceil(1.5 * Math.max(level.xSize, level.ySize, level.samples))));
    this.box.visible = true;
    this.outline.visible = true;
    this.labels.forEach((label) => { label.visible = true; });
    this.place();
    if (resetCamera) {
      this.resetCamera();
    }
    this.upload();
  }

  /**
   * Starts loading another level behind the one on screen, which stays until `present`: a coarse
   * picture is not blanked while the fine one comes in.
   */
  prepare(level: LevelSize): void {
    this.next = { level, values: new Uint8Array(level.xSize * level.ySize * level.samples),
      filled: new Uint8Array(level.xSize * level.ySize) };
  }

  /** Shows the level prepared, in place of the one on screen. */
  present(): void {
    const next = this.next;
    if (next === null || this.frame === null) {
      return;
    }
    this.begin(next.level, this.frame, false);
    this.values!.set(next.values);
    this.filled!.set(next.filled);
    this.upload();
  }

  /** Copies a block into the level being loaded (the one prepared, else the one begun); `upload` shows it. */
  write(block: VolumeBlock): void {
    const level = this.next?.level ?? this.level;
    const values = this.next?.values ?? this.values;
    const filled = this.next?.filled ?? this.filled;
    if (level === null || values === null || filled === null) {
      return;
    }
    const [x0, x1] = block.xRange;
    const [y0, y1] = block.yRange;
    const width = y1 - y0;
    for (let x = x0; x < x1; x++) {
      const from = (x - x0) * width;
      const to = x * level.ySize + y0;
      values.set(block.values.subarray(from * level.samples, (from + width) * level.samples), to * level.samples);
      filled.set(block.filled.subarray(from, from + width), to);
    }
  }

  /** The level on screen as it is held here: [x, y, samples] values and [x, y] filled flags; null without one. */
  contents(): { level: LevelSize; values: Uint8Array; filled: Uint8Array } | null {
    return this.level && this.values && this.filled ? { level: this.level, values: this.values, filled: this.filled }
      : null;
  }

  /** Sends what has been written to the graphics card and draws it. */
  upload(): void {
    if (this.volumeTexture && this.filledTexture) {
      this.volumeTexture.needsUpdate = true;
      this.filledTexture.needsUpdate = true;
      this.draw();
    }
  }

  /** The amplitudes of the level on screen at one depth, [xSize, ySize] with its filled flags; null without a volume. */
  depthSlice(sample: number): { level: LevelSize; values: Uint8Array; filled: Uint8Array } | null {
    const level = this.level;
    if (level === null || this.values === null || this.filled === null || sample < 0 || sample >= level.samples) {
      return null;
    }
    const cells = level.xSize * level.ySize;
    const values = new Uint8Array(cells);
    for (let cell = 0; cell < cells; cell++) {
      values[cell] = this.values[cell * level.samples + sample];
    }
    return { level, values, filled: this.filled };
  }

  setScale(lowPercent: number, highPercent: number): void {
    this.box.material.uniforms.uLow.value = lowPercent;
    this.box.material.uniforms.uHigh.value = highPercent;
    this.draw();
  }

  setOptions(options: VolumeOptions): void {
    const stretched = options.depthScale !== this.options.depthScale;
    this.options = { ...options };
    const uniforms = this.box.material.uniforms;
    uniforms.uMode.value = options.mode === "maximum" ? 1 : 0;
    uniforms.uOpacity.value = options.opacity;
    uniforms.uThreshold.value = options.thresholdPercent;
    if (stretched) {
      this.place();
    }
    this.draw();
  }

  /** The cursor, each coordinate a fraction of the way through the volume; null for none. */
  setCursor(cursor: { scan: number; index: number; depth: number } | null): void {
    this.cursor = cursor;
    this.placeCursor();
    this.draw();
  }

  /**
   * Where the probe is on the surface, in millimetres; null for none. Drawn on the volume's top face, or
   * past its edge as an arrow pointing to it.
   */
  setProbe(probe: ProbeSpan | null): void {
    this.probe = probe;
    this.placeProbe();
    this.draw();
  }

  private placeProbe(): void {
    const probe = this.probe;
    const frame = this.frame;
    this.probeLine.visible = probe !== null && this.box.visible;
    this.probeArrow = null;
    if (probe === null || frame === null) {
      this.probeLabel.style.display = "none";
      return;
    }
    const top = this.box.position.y + this.box.scale.y / 2;
    const across = Math.max(this.box.scale.x, this.box.scale.z);
    const marker = marker3d(probe, { scanLow: frame.scanLow, scanHigh: frame.scanHigh, indexLow: frame.indexLow,
      indexHigh: frame.indexHigh }, top, across * 0.03, across * 0.12);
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

  /** Moves the camera towards what it looks at (a factor below 1) or away from it. */
  zoomBy(factor: number): void {
    if (this.controls === null) {
      return;
    }
    const target = this.controls.target;
    this.camera.position.sub(target).multiplyScalar(factor).add(target);
    this.controls.update();
    this.draw();
  }

  resetCamera(): void {
    if (this.frame === null || this.controls === null) {
      return;
    }
    const size = this.box.scale;
    const centre = this.box.position;
    const reach = Math.max(size.x, size.y, size.z);
    const distance = 0.5 * size.length() / Math.tan(THREE.MathUtils.degToRad(this.camera.fov / 2)) * 1.05;
    this.camera.near = reach / 1000;
    this.camera.far = reach * 100;
    this.camera.updateProjectionMatrix();
    this.camera.position.set(centre.x - distance * 0.45, centre.y + distance * 0.55, centre.z + distance * 0.7);
    this.controls.target.copy(centre);
    this.controls.update();
    this.draw();
  }

  /** Draws on the next animation frame, however often it is asked. */
  draw(): void {
    if (this.renderer !== null && !this.pending) {
      this.pending = true;
      requestAnimationFrame(() => {
        this.pending = false;
        this.paint();
      });
    }
  }

  // -- placing things in the scene ---------------------------------------------------------------
  /** World coordinates are millimetres: x is scan, y is up (depth is down, stretched) and z is index. */
  private place(): void {
    const frame = this.frame;
    if (frame === null) {
      return;
    }
    const stretch = this.options.depthScale;
    const size = new THREE.Vector3(frame.scanHigh - frame.scanLow, (frame.depthHigh - frame.depthLow) * stretch,
      frame.indexHigh - frame.indexLow);
    const centre = new THREE.Vector3((frame.scanLow + frame.scanHigh) / 2,
      -(frame.depthLow + frame.depthHigh) / 2 * stretch, (frame.indexLow + frame.indexHigh) / 2);
    for (const object of [this.box, this.outline]) {
      object.scale.copy(size);
      object.position.copy(centre);
    }
    const low = centre.clone().addScaledVector(size, -0.5);
    const high = centre.clone().addScaledVector(size, 0.5);
    this.labels[0].position.set(centre.x, high.y, low.z);
    this.labels[1].position.set(low.x, high.y, centre.z);
    this.labels[2].position.set(low.x, centre.y, low.z);
    this.placeCursor();
    this.placeProbe();
  }

  private placeCursor(): void {
    const cursor = this.cursor;
    this.cursorLines.visible = cursor !== null && this.box.visible;
    if (cursor === null || this.frame === null) {
      return;
    }
    const size = this.box.scale;
    const low = this.box.position.clone().addScaledVector(size, -0.5);
    const high = this.box.position.clone().addScaledVector(size, 0.5);
    const x = low.x + cursor.scan * size.x;
    const z = low.z + cursor.index * size.z;
    const y = high.y - cursor.depth * size.y;
    const points: number[] = [];
    const colours: number[] = [];
    const loop = (corners: number[][], colour: string) => {
      const rgb = new THREE.Color(colour);
      corners.forEach((corner, number) => {
        points.push(...corner, ...corners[(number + 1) % corners.length]);
        colours.push(rgb.r, rgb.g, rgb.b, rgb.r, rgb.g, rgb.b);
      });
    };
    // The index x depth slice (at one scan position), the scan x depth slice and the depth.
    loop([[x, high.y, low.z], [x, high.y, high.z], [x, low.y, high.z], [x, low.y, low.z]], SCAN_COLOUR);
    loop([[low.x, high.y, z], [high.x, high.y, z], [high.x, low.y, z], [low.x, low.y, z]], INDEX_COLOUR);
    loop([[low.x, y, low.z], [high.x, y, low.z], [high.x, y, high.z], [low.x, y, high.z]], DEPTH_COLOUR);
    this.cursorLines.geometry.dispose();
    this.cursorLines.geometry = new THREE.BufferGeometry()
      .setAttribute("position", new THREE.Float32BufferAttribute(points, 3))
      .setAttribute("color", new THREE.Float32BufferAttribute(colours, 3));
  }

  private paint(): void {
    const renderer = this.renderer!;
    const width = this.holder.clientWidth;
    const height = this.holder.clientHeight;
    if (width < 2 || height < 2) {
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


/** A small text label that keeps its size on screen. */
function textSprite(text: string): THREE.Sprite {
  const canvas = document.createElement("canvas");
  canvas.width = 256;
  canvas.height = 64;
  const context = canvas.getContext("2d")!;
  context.font = "28px system-ui, sans-serif";
  context.fillStyle = "#aab2bd";
  context.textAlign = "center";
  context.textBaseline = "middle";
  context.fillText(text, 128, 32);
  const sprite = new THREE.Sprite(new THREE.SpriteMaterial({
    map: new THREE.CanvasTexture(canvas), sizeAttenuation: false, depthTest: false, transparent: true,
  }));
  sprite.scale.set(0.16, 0.04, 1);
  sprite.renderOrder = 3;
  return sprite;
}
