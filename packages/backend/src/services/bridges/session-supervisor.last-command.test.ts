import { MessageType } from "@matter/main/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BridgeDataProvider } from "./bridge-data-provider.js";
import { ignoredControllers } from "./ignored-controllers.js";
import { SessionSupervisor } from "./session-supervisor.js";

const ALEXA = BigInt("0xa5304e53616f4273");
const APPLE = BigInt("0x0b0b0b0b0b0b0b0b");
const ECHO = BigInt(7);

function fakeSession(id: number, peerNodeId = ECHO, globalId = ALEXA) {
  return {
    id,
    peerNodeId,
    fabric: { fabricIndex: globalId === ALEXA ? 1 : 2, globalId },
    subscriptions: { size: 0, [Symbol.iterator]: () => [][Symbol.iterator]() },
    isClosing: false,
    isPeerActive: true,
    initiateForceClose: vi.fn(async () => {}),
  };
}
type FakeSession = ReturnType<typeof fakeSession>;

const messageTypes = {
  read: MessageType.ReadRequest,
  subscribe: MessageType.SubscribeRequest,
  invoke: MessageType.InvokeRequest,
  write: MessageType.WriteRequest,
};

interface Message {
  type: keyof typeof messageTypes;
  endpointId?: number;
  payloadHeader: { messageType: number };
}

function makeSupervisor(...sessions: FakeSession[]) {
  const event = { on: () => {}, off: () => {} };
  const fabrics = [{ fabricIndex: 1 }, { fabricIndex: 2 }];
  let fabricAdded: ((fabric: object) => void) | undefined;
  const served = vi.fn(async (..._args: unknown[]) => {});
  // matter.js decodes the request and hands it to the handler for its type
  const interactionServer = {
    handleInvokeRequest: served,
    handleWriteRequest: served,
    onNewExchange: async (exchange: object, message: Message) => {
      const { type, endpointId } = message;
      if (type === "invoke") {
        await interactionServer.handleInvokeRequest(exchange, {
          invokeRequests: [{ commandPath: { endpointId } }],
        });
      } else if (type === "write") {
        await interactionServer.handleWriteRequest(exchange, {
          writeRequests: [{ path: { endpointId } }],
        });
      }
    },
  };
  const instances: Record<string, unknown> = {
    InteractionServer: interactionServer,
    FabricManager: {
      fabrics,
      events: {
        added: {
          on: (fn: (fabric: object) => void) => {
            fabricAdded = fn;
          },
          off: () => {},
        },
      },
    },
    SessionManager: {
      sessions: Object.assign(sessions, { added: event, deleted: event }),
      subscriptionsChanged: event,
    },
  };
  const env = {
    has: () => false,
    get: (type: { name: string }) => instances[type.name],
    maybeGet: (type: { name: string }) => instances[type.name],
    eventsFor: () => ({ added: event, deleted: event }),
  };
  const sup = new SessionSupervisor(
    { debug() {}, info() {}, warn() {}, error() {} } as never,
    { env } as never,
    { id: "b", featureFlags: {} } as unknown as BridgeDataProvider,
    () => ({ id: "b", name: "b" }),
    0,
  );
  sup.start();
  return {
    sup,
    sessions,
    fabrics,
    served,
    interactionServer,
    addFabric: (fabricIndex: number) =>
      fabricAdded?.({ fabricIndex, rootVendorId: 1 }),
    request: (
      session: object,
      type: keyof typeof messageTypes,
      endpointId: number | undefined = 2,
    ) =>
      interactionServer.onNewExchange(
        { session, close: async () => {} },
        {
          type,
          endpointId,
          payloadHeader: { messageType: messageTypes[type] },
        },
      ),
    commands: () => sup.getSessionInfo().lastCommands,
  };
}

const alexaCommand = (lastCommandMsAgo: number, peerNodeId = "7") => ({
  fabricIndex: 1,
  peerNodeId,
  lastCommandMsAgo,
});

describe("last command per controller", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    ignoredControllers.set([]);
    vi.useRealTimers();
  });

  it.each(["invoke", "write"] as const)("counts a device %s", async (type) => {
    const session = fakeSession(1);
    const m = makeSupervisor(session);

    await m.request(session, type);
    vi.advanceTimersByTime(5_000);

    expect(m.commands()).toEqual([alexaCommand(5_000)]);
    expect(m.served).toHaveBeenCalledTimes(1);
  });

  it("leaves reads and subscribes out, the watchdog signal keeps reads", async () => {
    const session = fakeSession(1);
    const m = makeSupervisor(session);
    const watchdogSignal = () =>
      m.sup.getSessionInfo().sessions[0].lastCommandImRequestMsAgo;

    await m.request(session, "subscribe");
    expect(watchdogSignal()).toBeNull();
    await m.request(session, "read");

    expect(watchdogSignal()).toBe(0);
    expect(m.commands()).toEqual([]);

    await m.request(session, "invoke");
    vi.advanceTimersByTime(60_000);
    await m.request(session, "read");

    expect(watchdogSignal()).toBe(0);
    expect(m.commands()).toEqual([alexaCommand(60_000)]);
  });

  it("keeps the time per controller over new sessions and a bridge restart", async () => {
    const session = fakeSession(1);
    const other = fakeSession(2, BigInt(8));
    const m = makeSupervisor(session, other);
    await m.request(session, "invoke");
    vi.advanceTimersByTime(60_000);
    await m.request(other, "invoke");

    m.sessions.length = 0;
    expect(m.commands()).toEqual([alexaCommand(60_000), alexaCommand(0, "8")]);

    m.sup.stop();
    m.sup.start();
    const replacement = fakeSession(3);
    m.sessions.push(replacement);
    await m.request(replacement, "read");
    expect(m.commands()).toEqual([alexaCommand(60_000), alexaCommand(0, "8")]);

    await m.request(replacement, "invoke");
    expect(m.commands()).toEqual([alexaCommand(0), alexaCommand(0, "8")]);
    m.sup.stop();
  });

  it("forgets the controllers of a removed fabric only", async () => {
    const alexa = fakeSession(1);
    const apple = fakeSession(2, ECHO, APPLE);
    const m = makeSupervisor(alexa, apple);
    await m.request(alexa, "invoke");
    await m.request(apple, "invoke");

    m.fabrics.shift();

    expect(m.commands()).toEqual([{ ...alexaCommand(0), fabricIndex: 2 }]);
  });

  it("starts over when a new fabric gets the index of a removed one", async () => {
    const alexa = fakeSession(1);
    const m = makeSupervisor(alexa);
    await m.request(alexa, "invoke");

    m.addFabric(1);

    expect(m.commands()).toEqual([]);
  });

  it.each([
    "invoke",
    "write",
  ] as const)("does not count an administrative %s on the root endpoint", async (type) => {
    const pase = { ...fakeSession(1, BigInt(0)), fabric: undefined };
    const session = fakeSession(2);
    const m = makeSupervisor(session);

    await m.request(pase, type, 0);
    await m.request(session, type, 0);

    expect(m.commands()).toEqual([]);
    expect(m.served).toHaveBeenCalledTimes(2);
  });

  it("counts a group command, it names no endpoint", async () => {
    const session = fakeSession(1);
    const m = makeSupervisor(session);

    await m.interactionServer.handleInvokeRequest(
      { session },
      { invokeRequests: [{ commandPath: {} }] },
    );

    expect(m.commands()).toEqual([alexaCommand(0)]);
  });

  it("does not count an ignored controller", async () => {
    const session = fakeSession(1);
    const m = makeSupervisor(session);
    ignoredControllers.set([
      { compressedFabricId: "a5304e53616f4273", nodeId: "7" },
    ]);

    await m.request(session, "invoke");

    expect(m.served).not.toHaveBeenCalled();
    expect(m.commands()).toEqual([]);
  });

  it("serves the request when the bookkeeping fails", async () => {
    const m = makeSupervisor();
    const request = { invokeRequests: undefined };

    await m.interactionServer.handleInvokeRequest(
      { session: fakeSession(1) },
      request,
    );

    expect(m.served).toHaveBeenCalledTimes(1);
    expect(m.commands()).toEqual([]);
  });
});
