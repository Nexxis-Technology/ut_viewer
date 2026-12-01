// How the page is laid out: a bar across the top, the settings panel on the left and the cursor
// panel on the right (each opened and closed from the bar), and between them the workspaces, one
// at a time, chosen by tabs: the scan (C-scan, the two B-scans through the cursor and the A-scan,
// their axes lined up), the 3D views, and the frames.

import { el } from "./dom.ts";
import type { SettingsGroup, SettingsUser } from "./settings.ts";

/** One of the areas of charts the tabs choose between. It says which settings its charts use. */
export interface Workspace extends SettingsUser {
  id: string;
  name: string;
  element: HTMLElement;
}

interface Kept {
  settings: boolean;
  cursor: boolean;
  tab: string;
}

const KEY = "ut-viewer.layout.v2";
/** Below this window width the panels slide over the charts and start closed (style.css has the same number). */
const NARROW = 1000;

const ICON_FILL = '<svg viewBox="0 0 16 16" width="14" height="14"><path d="M9.5 2H14v4.5M6.5 14H2V9.5M14 2 9 7M2 14l5-5" ' +
  'fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const ICON_GRID = '<svg viewBox="0 0 16 16" width="14" height="14"><path d="M2 2h5v5H2zM9 2h5v5H9zM2 9h5v5H2zM9 9h5v5H9z" ' +
  'fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/></svg>';

export class Layout {
  /** Called when another workspace is shown. */
  onTab: ((id: string) => void) | null = null;

  private readonly workspaces: Workspace[];
  private readonly settingsPanel: HTMLElement;
  private readonly cursorPanel: HTMLElement;
  private readonly settingsButton = el("button", { class: "toggle", title: "Show or hide the settings" }, "Settings");
  private readonly cursorButton = el("button", { class: "toggle", title: "Show or hide the cursor's values and repeats" },
    "Cursor");
  private readonly nameElement = el("span", { class: "name" }, "UT Viewer");
  private readonly content = el("div", { class: "content" });
  private readonly tabs = el("div", { class: "tabs" });
  private readonly scroller = el("div", { class: "scroller" });
  private readonly welcome: HTMLElement;
  private readonly tabButtons = new Map<string, HTMLButtonElement>();
  private kept: Kept;
  private charts = false;

  /**
   * `status` are the lines that say how a dataset followed live stands: they sit in the bar, where
   * they stay in view whichever panels are open. `problems` goes along the bottom.
   */
  constructor(root: HTMLElement, parts: { settings: HTMLElement; cursor: HTMLElement; status: HTMLElement[];
    welcome: HTMLElement; problems: HTMLElement; workspaces: Workspace[] }) {
    this.workspaces = parts.workspaces;
    this.settingsPanel = parts.settings;
    this.cursorPanel = parts.cursor;
    this.welcome = parts.welcome;
    this.kept = this.remembered();

    for (const workspace of this.workspaces) {
      workspace.element.classList.add("workspace");
      const tab = el("button", { class: "tab" }, workspace.name);
      tab.addEventListener("click", () => this.show(workspace.id));
      this.tabButtons.set(workspace.id, tab);
      this.tabs.append(tab);
    }
    this.scroller.append(this.welcome);
    this.content.append(this.tabs, this.scroller);
    this.settingsButton.addEventListener("click", () => this.open({ settings: !this.kept.settings }));
    this.cursorButton.addEventListener("click", () => this.open({ cursor: !this.kept.cursor }));
    root.append(
      el("header", { class: "topbar" }, this.settingsButton, this.nameElement, ...parts.status,
        el("span", { class: "spacer" }), this.cursorButton),
      el("div", { class: "main" }, this.settingsPanel, this.content, this.cursorPanel),
      parts.problems);
    this.apply();
  }

  /** The workspace on screen. */
  get tab(): string {
    return this.kept.tab;
  }

  /** The groups of settings that what is on screen uses: none until a dataset is open. */
  settingsInUse(): readonly SettingsGroup[] {
    const shown = this.workspaces.find((workspace) => workspace.id === this.kept.tab);
    return this.charts && shown ? shown.settings() : [];
  }

  /** Puts the workspaces where the welcome was: a dataset is open. */
  showCharts(): void {
    if (!this.charts) {
      this.charts = true;
      this.welcome.replaceWith(...this.workspaces.map((workspace) => workspace.element));
      this.apply();
      this.onTab?.(this.kept.tab);
    }
  }

  /** The name in the bar: what is being looked at. */
  setName(name: string): void {
    this.nameElement.textContent = name;
    this.nameElement.title = name;
  }

  /** Opens or closes the panels. */
  open(panels: { settings?: boolean; cursor?: boolean }): void {
    this.kept = { ...this.kept, ...panels };
    this.remember();
    this.apply();
  }

  /** Shows one of the workspaces. */
  show(id: string): void {
    if (this.workspaces.some((workspace) => workspace.id === id) && id !== this.kept.tab) {
      this.kept.tab = id;
      this.remember();
      this.apply();
      this.onTab?.(id);
    }
  }

  /** For the check: the layout as a first start gives it, whatever an earlier session left. */
  reset(): void {
    const before = this.kept.tab;
    this.kept = { settings: window.innerWidth > NARROW, cursor: window.innerWidth > NARROW,
      tab: this.workspaces[0].id };
    this.apply();
    if (before !== this.kept.tab) {
      this.onTab?.(this.kept.tab);
    }
  }

  /** For the check: how the page is laid out now. */
  describe(): Record<string, unknown> {
    const panes = [...this.content.querySelectorAll<HTMLElement>(".workspace.shown .pane")]
      .filter((pane) => pane.offsetParent !== null)
      .map((pane) => {
        const box = pane.getBoundingClientRect();
        return { title: pane.querySelector(".title")?.textContent ?? "", x: Math.round(box.left), y: Math.round(box.top),
          width: Math.round(box.width), height: Math.round(box.height) };
      });
    return {
      settings: this.kept.settings, cursor: this.kept.cursor, tab: this.kept.tab, width: this.content.clientWidth,
      scrolls: this.scroller.scrollHeight > this.scroller.clientHeight + 1 ||
        this.scroller.scrollWidth > this.scroller.clientWidth + 1,
      panes,
    };
  }

  private apply(): void {
    this.settingsPanel.classList.toggle("closed", !this.kept.settings);
    this.cursorPanel.classList.toggle("closed", !this.kept.cursor);
    this.settingsButton.setAttribute("aria-pressed", String(this.kept.settings));
    this.cursorButton.setAttribute("aria-pressed", String(this.kept.cursor));
    this.tabs.classList.toggle("shown", this.charts);
    for (const workspace of this.workspaces) {
      workspace.element.classList.toggle("shown", workspace.id === this.kept.tab);
      this.tabButtons.get(workspace.id)!.setAttribute("aria-selected", String(workspace.id === this.kept.tab));
    }
  }

  private remembered(): Kept {
    // On a narrow window the panels cover the charts, so they start closed there.
    const kept: Kept = { settings: window.innerWidth > NARROW, cursor: window.innerWidth > NARROW,
      tab: this.workspaces[0].id };
    try {
      const stored = JSON.parse(localStorage.getItem(KEY) ?? "null") as Partial<Kept> | null;
      if (stored && window.innerWidth > NARROW) {
        kept.settings = stored.settings ?? kept.settings;
        kept.cursor = stored.cursor ?? kept.cursor;
      }
      if (stored?.tab && this.workspaces.some((workspace) => workspace.id === stored.tab)) {
        kept.tab = stored.tab;
      }
    } catch {
      // Nothing stored, or not readable: the defaults stand.
    }
    return kept;
  }

  private remember(): void {
    try {
      localStorage.setItem(KEY, JSON.stringify(this.kept));
    } catch {
      // Not kept for the next session; the layout still applies to this one.
    }
  }
}

/**
 * Lets each pane of a group fill the group's whole area, the others hidden meanwhile: a button at
 * the pane's top right, pressed again (or Esc) to go back.
 */
export class Maximiser {
  /** Called with the pane that fills the area now; null when all are shown. */
  onChange: ((id: string | null) => void) | null = null;

  private readonly container: HTMLElement;
  private readonly panes: Array<{ id: string; element: HTMLElement }>;
  private readonly buttons = new Map<string, HTMLButtonElement>();
  private shown: string | null = null;

  constructor(container: HTMLElement, panes: Array<{ id: string; element: HTMLElement }>) {
    this.container = container;
    this.panes = panes;
    for (const pane of panes) {
      const button = el("button", { class: "fill" });
      button.addEventListener("click", () => this.fill(this.shown === pane.id ? null : pane.id));
      this.buttons.set(pane.id, button);
      pane.element.querySelector("header")!.append(el("span", { class: "pane-buttons" }, button));
    }
    window.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && this.shown !== null && this.container.offsetParent !== null) {
        this.fill(null);
      }
    });
    this.apply();
  }

  /** The pane that fills the area; null when all are shown. */
  get current(): string | null {
    return this.shown;
  }

  fill(id: string | null): void {
    this.shown = id !== null && this.panes.some((pane) => pane.id === id) ? id : null;
    this.apply();
    this.onChange?.(this.shown);
  }

  private apply(): void {
    this.container.classList.toggle("maxed", this.shown !== null);
    for (const pane of this.panes) {
      pane.element.classList.toggle("shown", this.shown === pane.id);
      const button = this.buttons.get(pane.id)!;
      button.innerHTML = this.shown === pane.id ? ICON_GRID : ICON_FILL;
      button.title = this.shown === pane.id ? "Show all four again (Esc)" : "Fill the area with this chart";
    }
  }
}
