// Small helpers for building the page and writing numbers.

type Child = Node | string | null | undefined | false;

export function el<K extends keyof HTMLElementTagNameMap>(tag: K, attributes: Record<string, string> = {},
  ...children: Child[]): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  for (const [name, value] of Object.entries(attributes)) {
    if (name === "class") {
      element.className = value;
    } else {
      element.setAttribute(name, value);
    }
  }
  append(element, ...children);
  return element;
}

export function append(parent: Node, ...children: Child[]): void {
  for (const child of children) {
    if (child !== null && child !== undefined && child !== false) {
      parent.appendChild(typeof child === "string" ? document.createTextNode(child) : child);
    }
  }
}

export function clear(element: Element): void {
  element.replaceChildren();
}

/**
 * Whether a turn of the wheel is meant to zoom: only with Shift, Ctrl or Cmd held. A plain turn is
 * left alone, so that it scrolls the charts as it does anywhere else on the page. (A pinch on a
 * trackpad arrives as a wheel turn with Ctrl, so it zooms too.)
 */
export function zoomsWith(event: WheelEvent): boolean {
  return event.shiftKey || event.ctrlKey || event.metaKey;
}

/**
 * How much a wheel turn that zooms changes the scale: above 1 zooms out. With Shift a browser may
 * report the turn as sideways; a pinch comes in small steps and counts for more.
 */
export function zoomFactor(event: WheelEvent): number {
  const turn = event.deltaY !== 0 ? event.deltaY : event.deltaX;
  const pinch = event.ctrlKey && Math.abs(turn) < 50;
  return Math.exp(turn * (pinch ? 0.01 : 0.0015));
}

/** The three zoom buttons of a chart: out, back to all of it (showing how far in it is), and in. */
export function zoomButtons(out: () => void, reset: () => void, into: () => void):
  { element: HTMLElement; label: HTMLButtonElement } {
  const button = (text: string, title: string, pressed: () => void) => {
    const made = el("button", { title }, text);
    made.addEventListener("click", pressed);
    return made;
  };
  const label = button("100%", "Back to 100 %: the whole picture", reset);
  label.classList.add("level");
  return {
    element: el("span", { class: "zoom" }, button("−", "Zoom out", out), label, button("+", "Zoom in", into)),
    label,
  };
}

/** A number with at most `digits` decimals and no trailing zeros. */
export function fmt(value: number, digits = 2): string {
  if (!Number.isFinite(value)) {
    return "-";
  }
  return String(Number(value.toFixed(digits)));
}

/** Tick values from `low` to `high` on a step of 1, 2 or 5 times a power of ten, about `wanted` of them. */
export function ticks(low: number, high: number, wanted: number): number[] {
  const span = high - low;
  if (!(span > 0) || wanted < 1) {
    return [];
  }
  const rough = span / wanted;
  const power = 10 ** Math.floor(Math.log10(rough));
  const step = [1, 2, 5, 10].map((factor) => factor * power).find((candidate) => candidate >= rough)!;
  const values: number[] = [];
  for (let value = Math.ceil(low / step - 1e-9) * step; value <= high + step * 1e-9; value += step) {
    values.push(Math.abs(value) < step * 1e-9 ? 0 : value);
  }
  return values;
}

/** A tick value written with the decimals its step needs, and no more. */
export function tickLabel(value: number, all: number[]): string {
  const step = all.length > 1 ? Math.abs(all[1] - all[0]) : Math.abs(value) || 1;
  let digits = 0;
  while (digits < 6 && Math.abs(step * 10 ** digits - Math.round(step * 10 ** digits)) > 1e-6 * step * 10 ** digits) {
    digits++;
  }
  return value.toFixed(digits);
}

/** Nanoseconds since the Unix epoch (decimal text) as a local date and time. */
export function stampText(stampNs: string): string {
  const date = new Date(Number(BigInt(stampNs) / 1_000_000n));
  return Number.isNaN(date.getTime()) ? "-" : date.toLocaleString();
}

/** The seconds from one stamp to another. */
export function secondsBetween(fromNs: string, toNs: string): number {
  return Number(BigInt(toNs) - BigInt(fromNs)) / 1e9;
}
