// A client of the WebSocket bridge (foxglove_bridge) the UT node's launch file starts for the
// viewer: enough of the Foxglove WebSocket protocol to subscribe to a topic and to call a service,
// with ROS 2 messages turned into plain objects and back. The viewer is not a ROS node; this is
// all the ROS it knows.

import { parse } from "@foxglove/rosmsg";
import { MessageReader, MessageWriter } from "@foxglove/rosmsg2-serialization";

/** The protocol the bridge speaks; it refuses a connection that does not ask for it. */
const SUBPROTOCOL = "foxglove.sdk.v1";
const OP_MESSAGE = 1;
const OP_CALL = 2;
const OP_RESPONSE = 3;

interface Schema {
  encoding?: string;
  schemaName?: string;
  schema: string;
}

interface Channel {
  id: number;
  topic: string;
  schema: string;
}

interface Service {
  id: number;
  name: string;
  writer: MessageWriter;
  reader: MessageReader;
}

interface Waiting {
  resolve(value: unknown): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
}

export class BridgeClient {
  /** Called once when the connection ends, however it ends, with why. */
  onClose: ((why: string) => void) | null = null;

  private socket: WebSocket | null = null;
  private readonly channels = new Map<string, Channel>();
  private readonly services = new Map<string, Service>();
  private readonly listeners = new Map<number, (message: unknown) => void>();
  private readonly wanted = new Map<string, { reader?: MessageReader; listener(message: unknown): void }>();
  private readonly calls = new Map<number, Waiting>();
  private readonly arrivals: Array<() => void> = [];
  private nextCall = 1;
  private nextSubscription = 1;
  private closed = false;

  /** Connects. Rejects, with a message for the user, when the bridge cannot be reached. */
  connect(url: string, timeoutMs = 5000): Promise<void> {
    return new Promise((resolve, reject) => {
      let settled = false;
      const fail = (why: string) => {
        if (!settled) {
          settled = true;
          reject(new Error(why));
        }
      };
      let socket: WebSocket;
      try {
        socket = new WebSocket(url, [SUBPROTOCOL]);
      } catch (error) {
        fail(`'${url}' is not an address a viewer bridge can have: ${error instanceof Error ? error.message : error}`);
        return;
      }
      socket.binaryType = "arraybuffer";
      this.socket = socket;
      const timer = setTimeout(() => {
        fail(`No viewer bridge answered at ${url}. Is the UT node running with viewer_bridge:=true?`);
        socket.close();
      }, timeoutMs);
      socket.onmessage = (event) => {
        if (typeof event.data === "string") {
          const message = JSON.parse(event.data) as { op: string } & Record<string, unknown>;
          if (message.op === "serverInfo" && !settled) {
            settled = true;
            clearTimeout(timer);
            resolve();
          }
          this.text(message);
        } else {
          this.binary(event.data as ArrayBuffer);
        }
      };
      socket.onerror = () => fail(`No viewer bridge could be reached at ${url}. Is the UT node running with ` +
        "viewer_bridge:=true, and is the address right?");
      socket.onclose = (event) => {
        clearTimeout(timer);
        fail(`The viewer bridge at ${url} closed the connection.`);
        this.ended(event.reason || "the connection to the viewer bridge was lost");
      };
    });
  }

  close(): void {
    this.closed = true;
    this.socket?.close();
  }

  /** Calls `listener` with every message of a topic, from when the bridge offers it. */
  subscribe(topic: string, listener: (message: unknown) => void): void {
    this.wanted.set(topic, { listener });
    this.follow(topic);
  }

  /** Calls a service and gives its response. Rejects when the bridge does not offer it in time, or the call fails. */
  async call(name: string, request: Record<string, unknown>, timeoutMs = 30000): Promise<Record<string, unknown>> {
    const service = await this.service(name, 5000);
    const socket = this.socket;
    if (socket === null || socket.readyState !== WebSocket.OPEN) {
      throw new Error("There is no connection to the viewer bridge.");
    }
    const payload = service.writer.writeMessage(request);
    const encoding = new TextEncoder().encode("cdr");
    const frame = new Uint8Array(1 + 4 + 4 + 4 + encoding.length + payload.length);
    const view = new DataView(frame.buffer);
    const call = this.nextCall++;
    view.setUint8(0, OP_CALL);
    view.setUint32(1, service.id, true);
    view.setUint32(5, call, true);
    view.setUint32(9, encoding.length, true);
    frame.set(encoding, 13);
    frame.set(payload, 13 + encoding.length);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.calls.delete(call);
        reject(new Error(`${name} did not answer within ${timeoutMs / 1000} s.`));
      }, timeoutMs);
      this.calls.set(call, { resolve: resolve as (value: unknown) => void, reject, timer });
      socket.send(frame);
    });
  }

  // -- what the bridge says ----------------------------------------------------------------------
  private text(message: { op: string } & Record<string, unknown>): void {
    if (message.op === "advertise") {
      for (const channel of message.channels as Channel[]) {
        this.channels.set(channel.topic, channel);
        this.follow(channel.topic);
      }
    } else if (message.op === "advertiseServices") {
      for (const offered of message.services as Array<Record<string, unknown>>) {
        // The schemas come as { schema } objects, or from older bridges as plain text.
        const request = (offered.request as Schema | undefined)?.schema ?? offered.requestSchema as string;
        const response = (offered.response as Schema | undefined)?.schema ?? offered.responseSchema as string;
        this.services.set(offered.name as string, {
          id: offered.id as number,
          name: offered.name as string,
          writer: new MessageWriter(parse(request, { ros2: true })),
          reader: new MessageReader(parse(response, { ros2: true })),
        });
      }
      this.arrivals.splice(0).forEach((arrived) => arrived());
    } else if (message.op === "serviceCallFailure") {
      const waiting = this.calls.get(message.callId as number);
      if (waiting) {
        this.calls.delete(message.callId as number);
        clearTimeout(waiting.timer);
        waiting.reject(new Error(String(message.message)));
      }
    }
  }

  private binary(data: ArrayBuffer): void {
    const view = new DataView(data);
    const op = view.getUint8(0);
    if (op === OP_MESSAGE) {
      const listener = this.listeners.get(view.getUint32(1, true));
      listener?.(new Uint8Array(data, 1 + 4 + 8));
    } else if (op === OP_RESPONSE) {
      const serviceId = view.getUint32(1, true);
      const waiting = this.calls.get(view.getUint32(5, true));
      const service = [...this.services.values()].find((candidate) => candidate.id === serviceId);
      if (!waiting || !service) {
        return;
      }
      this.calls.delete(view.getUint32(5, true));
      clearTimeout(waiting.timer);
      try {
        waiting.resolve(service.reader.readMessage(new Uint8Array(data, 13 + view.getUint32(9, true))));
      } catch (error) {
        waiting.reject(new Error(`The answer of ${service.name} could not be read: ` +
          `${error instanceof Error ? error.message : error}`));
      }
    }
  }

  /** Subscribes to a wanted topic once the bridge offers it. */
  private follow(topic: string): void {
    const wanted = this.wanted.get(topic);
    const channel = this.channels.get(topic);
    if (!wanted || !channel || wanted.reader || this.socket?.readyState !== WebSocket.OPEN) {
      return;
    }
    const reader = new MessageReader(parse(channel.schema, { ros2: true }));
    wanted.reader = reader;
    const id = this.nextSubscription++;
    this.listeners.set(id, (payload) => wanted.listener(reader.readMessage(payload as Uint8Array)));
    this.socket.send(JSON.stringify({ op: "subscribe", subscriptions: [{ id, channelId: channel.id }] }));
  }

  private service(name: string, timeoutMs: number): Promise<Service> {
    const known = this.services.get(name);
    if (known) {
      return Promise.resolve(known);
    }
    // The bridge finds a node's services a moment after the node starts.
    return new Promise((resolve, reject) => {
      const deadline = setTimeout(() => reject(new Error(
        `The viewer bridge does not offer ${name}. Is the UT node running, and is it this version?`)), timeoutMs);
      const look = () => {
        const found = this.services.get(name);
        if (found) {
          clearTimeout(deadline);
          resolve(found);
        } else {
          this.arrivals.push(look);
        }
      };
      look();
    });
  }

  private ended(why: string): void {
    for (const waiting of this.calls.values()) {
      clearTimeout(waiting.timer);
      waiting.reject(new Error(`The call was not answered: ${why}.`));
    }
    this.calls.clear();
    const onClose = this.onClose;
    this.onClose = null;
    if (!this.closed || onClose) {
      onClose?.(why);
    }
  }
}
