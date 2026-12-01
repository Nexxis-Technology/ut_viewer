// HTML text over a point of a 3D scene: sharp at any zoom, where a sprite's text would blur.

import * as THREE from "three";

import { labelCentre, onScreen } from "./probeMarker.ts";

/**
 * Puts `label` (absolutely placed in the view's holder, centred on its position) beside the arrow from
 * `from` to `tip` in the scene, past its tip; hides it when there is no arrow or it is behind the camera.
 */
export function placeLabel(label: HTMLElement, arrow: { from: THREE.Vector3; tip: THREE.Vector3 } | null,
  camera: THREE.Camera, width: number, height: number): void {
  const from = arrow === null ? null : onScreen(arrow.from.clone().project(camera), width, height);
  const tip = arrow === null ? null : onScreen(arrow.tip.clone().project(camera), width, height);
  label.style.display = from === null || tip === null ? "none" : "";
  if (from !== null && tip !== null) {
    const centre = labelCentre(from, tip, label.offsetWidth, label.offsetHeight, 8);
    label.style.left = `${centre.left}px`;
    label.style.top = `${centre.top}px`;
  }
}
