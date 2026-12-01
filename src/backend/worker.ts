// The backend's thread: reading HDF5 and putting volumes together are blocking work, kept off the
// application's main thread. One dataset is shown at a time: a file opened directly, or the
// dataset a UT node is writing, followed through its viewer bridge.

import { parentPort } from "node:worker_threads";

import type { LiveSummary, ProbePosition } from "../api/types.ts";
import { FileBackend } from "./fileBackend.ts";
import { LiveBackend } from "./liveBackend.ts";

export interface Request {
  id: number;
  method: string;
  args: unknown[];
}

export type Reply =
  | { id: number; result: unknown }
  | { id: number; error: string }
  | { progress: number }
  | { current: LiveSummary | null }
  | { position: ProbePosition }
  | { disconnected: string };

const QUERIES = ["describe", "getMap", "getChanges", "getVolumeInfo", "getVolumeBlock", "getBScan", "getFramesAt"];

let backend: FileBackend | LiveBackend | null = null;
let lastProgress = 0;

function send(reply: Reply): void {
  parentPort!.postMessage(reply);
}

function leave(): void {
  backend?.close();
  backend = null;
}

async function answer(request: Request): Promise<unknown> {
  if (request.method === "open") {
    leave();
    const opened = await FileBackend.open(request.args[0] as string);
    opened.onProgress = (fraction) => {
      // A few times a second is enough for a progress bar.
      const now = Date.now();
      if (now - lastProgress >= 100 || fraction >= 1) {
        lastProgress = now;
        send({ progress: fraction });
      }
    };
    backend = opened;
    return opened.describe();
  }
  if (request.method === "connect") {
    leave();
    const connected = await LiveBackend.connect(request.args[0] as string);
    backend = connected;
    connected.onCurrent = (current) => {
      if (backend === connected) {
        send({ current });
      }
    };
    // A probe's position comes with every frame; a display needs it twenty times a second at most.
    // What is passed on is the fastest movement since the last one sent, so that a moment of
    // moving too fast is not lost between two that are sent.
    const sent = new Map<string, number>();
    const fastest = new Map<string, number>();
    connected.onPosition = (position) => {
      if (backend !== connected) {
        return;
      }
      const stream = `${position.deviceNode}:${position.probeId}`;
      const peak = Math.abs(position.speedMmS) >= Math.abs(fastest.get(stream) ?? 0) ? position.speedMmS :
        fastest.get(stream)!;
      fastest.set(stream, peak);
      if (Date.now() - (sent.get(stream) ?? 0) >= 50) {
        sent.set(stream, Date.now());
        fastest.set(stream, 0);
        send({ position: { ...position, speedMmS: peak } });
      }
    };
    connected.onDisconnected = (why) => {
      if (backend === connected) {
        send({ disconnected: why });
      }
    };
    // The node's dataset, or null when it has none open yet: the page then waits for one.
    return await connected.whatIsOpen() === null ? null : connected.describe();
  }
  if (backend === null) {
    throw new Error("No dataset is open.");
  }
  if (!QUERIES.includes(request.method)) {
    throw new Error(`The backend has no call '${request.method}'.`);
  }
  const method = (backend as unknown as Record<string, (...args: unknown[]) => unknown>)[request.method];
  return method.apply(backend, request.args);
}

parentPort!.on("message", (request: Request) => {
  answer(request).then(
    (result) => send({ id: request.id, result }),
    (error: unknown) => send({ id: request.id, error: error instanceof Error ? error.message : String(error) }));
});
