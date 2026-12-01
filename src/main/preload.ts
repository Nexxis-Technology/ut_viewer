// What the page can reach of the application: the ViewerHost of api/types.ts, and nothing else.

import { contextBridge, ipcRenderer, webUtils } from "electron";

import type { HostCommand, ViewerHost } from "../api/types.ts";

type Outcome<T> = { ok: true; value: T } | { ok: false; message: string };

async function unwrap<T>(reply: Promise<Outcome<T>>): Promise<T> {
  const outcome = await reply;
  if (!outcome.ok) {
    throw new Error(outcome.message);
  }
  return outcome.value;
}

const host: ViewerHost = {
  openDialog: () => unwrap(ipcRenderer.invoke("open-dialog")),
  openPath: (path) => unwrap(ipcRenderer.invoke("open-path", path)),
  connect: (url) => unwrap(ipcRenderer.invoke("connect", url)),
  pathOfFile: (file) => webUtils.getPathForFile(file),
  call: ((method: string, ...args: unknown[]) => unwrap(ipcRenderer.invoke("call", method, args))) as ViewerHost["call"],
  onCommand: (listener) => {
    ipcRenderer.on("command", (_event, command: HostCommand) => listener(command));
  },
  ready: () => ipcRenderer.send("ready"),
  capture: (path, report, press) => ipcRenderer.invoke("capture", path, report, press),
};

contextBridge.exposeInMainWorld("utViewer", host);
