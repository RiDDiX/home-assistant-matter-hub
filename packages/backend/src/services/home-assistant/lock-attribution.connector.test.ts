import { afterEach, describe, expect, it, vi } from "vitest";
import type { LoggerService } from "../../core/app/logger.js";
import { HomeAssistantActions } from "./home-assistant-actions.js";
import type { HomeAssistantClient } from "./home-assistant-client.js";
import { LockAttribution } from "./lock-attribution.js";

type Message = { type: string; [key: string]: unknown };
type Evidence = {
  entityId: string;
  action: string;
  contextId: string;
  userId: string;
  operationIdentity: string;
  success: boolean;
};
type Operation = Omit<Evidence, "operationIdentity" | "success"> & {
  state: "pending" | "confirmed" | "failed";
  operationIdentity?: string;
  source?: string;
};

// Contract double only: no production receiver or provider adapter is implemented here.
function connectorDouble(
  options: { supported?: boolean; failService?: boolean } = {},
) {
  const callerId = "authenticated-bridge-caller";
  const entityId = "lock.external_vendor_front";
  const operations = new Map<string, Operation>();
  const accepted: Array<{ contextId: string; source: string }> = [];
  const debug = vi.fn();
  const send = vi.fn(async (message: Message): Promise<unknown> => {
    if (message.type === "call_service") {
      if (options.failService) throw { code: "service_validation_error" };
      const contextId = `actual-ha-context-${operations.size + 1}`;
      const target = message.target as { entity_id: string };
      operations.set(contextId, {
        entityId: target.entity_id,
        action: `${message.domain}.${message.service}`,
        contextId,
        userId: callerId,
        state: "pending",
      });
      return { context: { id: contextId } };
    }
    if (message.type === "lock_attribution/capabilities") {
      return {
        version: 1,
        entities: options.supported === false ? [] : [entityId],
      };
    }
    if (message.type !== "lock_attribution/report")
      throw new Error("Unexpected message");
    const operation = operations.get(String(message.context_id));
    if (
      !operation ||
      operation.entityId !== message.entity_id ||
      operation.action !== message.action ||
      operation.userId !== callerId ||
      typeof message.source !== "string"
    )
      return { accepted: false };
    if (operation.state === "failed") return { accepted: false };
    if (operation.state === "pending")
      return { accepted: false, pending: true };
    if (operation.source !== undefined && operation.source !== message.source)
      return { accepted: false };
    if (operation.source === undefined) {
      operation.source = message.source;
      accepted.push({ contextId: operation.contextId, source: message.source });
    }
    return { accepted: true };
  });
  const client = {
    haRunning: true,
    isAdmin: false,
    runningSince: 1,
    messageTimeoutMs: 100,
    connection: { sendMessagePromise: send },
  };
  const logger = {
    get: () => ({ debug, info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
  };
  const actions = new HomeAssistantActions(
    logger as unknown as LoggerService,
    client as unknown as HomeAssistantClient,
    { retryAttempts: 1 },
  );
  const handoff = new LockAttribution(client as unknown as HomeAssistantClient);
  const observe = (evidence: Evidence) => {
    const operation = operations.get(evidence.contextId);
    if (
      !operation ||
      operation.entityId !== evidence.entityId ||
      operation.action !== evidence.action ||
      operation.userId !== evidence.userId ||
      !evidence.operationIdentity
    )
      return;
    operation.state = evidence.success ? "confirmed" : "failed";
    operation.operationIdentity = evidence.operationIdentity;
  };
  return {
    actions,
    handoff,
    send,
    accepted,
    callerId,
    entityId,
    observe,
    debug,
  };
}

function evidenceFor(
  receiver: ReturnType<typeof connectorDouble>,
  action: string,
): Evidence {
  return {
    entityId: receiver.entityId,
    action,
    contextId: "actual-ha-context-1",
    userId: receiver.callerId,
    operationIdentity: "provider-acknowledgement-7",
    success: true,
  };
}

describe("sender contract with a standalone connector double", () => {
  afterEach(() => vi.useRealTimers());

  it.each([
    "lock.lock",
    "lock.unlock",
    "lock.open",
  ])("delivers source for %s after exact evidence without admin or a second lock command", async (action) => {
    vi.useFakeTimers();
    const receiver = connectorDouble();
    receiver.actions.call(
      { action, source: "Orbit Home", data: { code: "654321" } },
      receiver.entityId,
    );
    await vi.advanceTimersByTimeAsync(150);
    expect(receiver.accepted).toEqual([]);
    const evidence = evidenceFor(receiver, action);
    receiver.observe({ ...evidence, contextId: "unrelated-context" });
    receiver.observe({ ...evidence, userId: "another-caller" });
    receiver.observe({ ...evidence, entityId: "lock.another_vendor" });
    receiver.observe({
      ...evidence,
      action: action === "lock.lock" ? "lock.unlock" : "lock.lock",
    });
    await vi.advanceTimersByTimeAsync(500);
    expect(receiver.accepted).toEqual([]);
    receiver.observe(evidence);
    await vi.advanceTimersByTimeAsync(500);
    expect(receiver.accepted).toEqual([
      { contextId: evidence.contextId, source: "Orbit Home" },
    ]);
    const calls = receiver.send.mock.calls.map(([message]) => message);
    expect(
      calls.filter((message) => message.type === "call_service"),
    ).toHaveLength(1);
    expect(calls.some((message) => message.type === "fire_event")).toBe(false);
    expect(
      calls.filter((message) => message.type === "lock_attribution/report"),
    ).toEqual([
      expect.objectContaining({
        context_id: evidence.contextId,
        entity_id: evidence.entityId,
        action,
        source: "Orbit Home",
      }),
      expect.objectContaining({
        context_id: evidence.contextId,
        entity_id: evidence.entityId,
        action,
        source: "Orbit Home",
      }),
      expect.objectContaining({
        context_id: evidence.contextId,
        entity_id: evidence.entityId,
        action,
        source: "Orbit Home",
      }),
    ]);
    for (const message of calls.filter((m) =>
      m.type.startsWith("lock_attribution/"),
    )) {
      expect(JSON.stringify(message)).not.toContain("654321");
      expect(message).not.toHaveProperty("user_id");
    }
    expect(JSON.stringify(receiver.debug.mock.calls)).not.toContain("654321");
  });

  it("never reports a failed HA service call", async () => {
    vi.useFakeTimers();
    const receiver = connectorDouble({ failService: true });
    receiver.actions.call(
      { action: "lock.unlock", source: "Orbit Home" },
      receiver.entityId,
    );
    await vi.advanceTimersByTimeAsync(1000);
    expect(receiver.send.mock.calls.map(([message]) => message.type)).toEqual([
      "call_service",
    ]);
    expect(receiver.accepted).toEqual([]);
  });

  it("stops pending delivery when exact provider evidence reports failure", async () => {
    vi.useFakeTimers();
    const receiver = connectorDouble();
    receiver.actions.call(
      { action: "lock.unlock", source: "Orbit Home" },
      receiver.entityId,
    );
    await vi.advanceTimersByTimeAsync(150);
    receiver.observe({
      ...evidenceFor(receiver, "lock.unlock"),
      success: false,
    });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(receiver.accepted).toEqual([]);
    expect(
      receiver.send.mock.calls.filter(
        ([m]) => m.type === "lock_attribution/report",
      ),
    ).toHaveLength(2);
    expect(
      receiver.send.mock.calls.filter(([m]) => m.type === "call_service"),
    ).toHaveLength(1);
  });

  it("keeps normal control when the connector cannot observe the lock", async () => {
    vi.useFakeTimers();
    const receiver = connectorDouble({ supported: false });
    receiver.actions.call(
      { action: "lock.unlock", source: "Orbit Home" },
      receiver.entityId,
    );
    await vi.advanceTimersByTimeAsync(1000);
    expect(receiver.send.mock.calls.map(([message]) => message.type)).toEqual([
      "call_service",
      "lock_attribution/capabilities",
    ]);
  });

  it("allows identical metadata replay and rejects a changed source without repeating control", async () => {
    vi.useFakeTimers();
    const receiver = connectorDouble();
    receiver.actions.call(
      { action: "lock.unlock", source: "Orbit Home" },
      receiver.entityId,
    );
    await vi.advanceTimersByTimeAsync(150);
    const evidence = evidenceFor(receiver, "lock.unlock");
    receiver.observe(evidence);
    await vi.advanceTimersByTimeAsync(500);
    expect(
      await receiver.handoff.report(
        receiver.entityId,
        "lock.unlock",
        evidence.contextId,
        "Orbit Home",
      ),
    ).toBe(true);
    expect(
      await receiver.handoff.report(
        receiver.entityId,
        "lock.unlock",
        evidence.contextId,
        "Other Controller",
      ),
    ).toBe(false);
    expect(receiver.accepted).toHaveLength(1);
    expect(
      receiver.send.mock.calls.filter(([m]) => m.type === "call_service"),
    ).toHaveLength(1);
  });
});
