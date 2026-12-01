// Which settings are on screen follows what is on screen.
//
// Every setting belongs to one group, named for what it sets. Whatever shows charts (a workspace of
// the layout) declares the groups its charts use, and the settings panel shows a group only while
// something on screen uses it. So a setting is never tied to a tab: it is tied to what it acts on,
// and a group used by several workspaces is declared by each of them. To add a setting, put it in
// the group it belongs to (or a new one, declared by whatever draws with it); nothing else changes.

/** The groups of settings. What is in no group (the dataset) is always shown. */
export const SETTINGS_GROUPS = {
  /** Which map, painting, value mode and policy is shown. */
  view: "View",
  /** The colours of a map's values: the C-scan, the material. */
  mapScale: "Map colour scale",
  /** The colours of amplitudes: the B-scans, the amplitude volume. */
  amplitudeScale: "Amplitude colour scale",
  /** How the amplitude volume is drawn. */
  volumeDrawing: "Amplitude volume",
  /** The space the 3D views are drawn in: its depth stretch and the camera. */
  scene: "3D view",
} as const;

export type SettingsGroup = keyof typeof SETTINGS_GROUPS;

/** Something on screen that settings act on: it says which groups it uses now. */
export interface SettingsUser {
  settings(): readonly SettingsGroup[];
}
