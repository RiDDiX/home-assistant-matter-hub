import { beforeEach, describe, expect, it, vi } from "vitest";
import { diagnosticEventBus } from "../diagnostics/diagnostic-event-bus.js";
import { EntityIsolationService } from "./entity-isolation-service.js";

const BRIDGE_ID = "ed5b4f8d042e4599b833f21da4ededba";
const ENTITY_NAME = "Küchenlicht";

function makeError(pattern: string): Error {
  return new Error(
    `${BRIDGE_ID}.aggregator.${ENTITY_NAME}.onOff.on: ${pattern}`,
  );
}

describe("EntityIsolationService", () => {
  beforeEach(() => {
    EntityIsolationService.clearIsolatedEntities(BRIDGE_ID);
  });

  describe("parseEndpointPath", () => {
    it("should parse aggregator path from error message", () => {
      const result = EntityIsolationService.parseEndpointPath(
        `${BRIDGE_ID}.aggregator.${ENTITY_NAME}.onOff.on`,
      );
      expect(result).toEqual({
        bridgeId: BRIDGE_ID,
        entityName: ENTITY_NAME,
      });
    });

    it("should return null for messages without aggregator path", () => {
      expect(
        EntityIsolationService.parseEndpointPath("some random error"),
      ).toBeNull();
    });

    // #435: a part that fails during construction is named without a trailing
    // cluster segment, so the path ends at the entity id.
    it("should parse a path that ends at the endpoint id", () => {
      expect(
        EntityIsolationService.parseEndpointPath(
          `Error initializing part ${BRIDGE_ID}.aggregator.${ENTITY_NAME}`,
        ),
      ).toEqual({ bridgeId: BRIDGE_ID, entityName: ENTITY_NAME });
    });

    it("should parse a path closed by a reactor bracket", () => {
      expect(
        EntityIsolationService.parseEndpointPath(
          `Error in reactor<${BRIDGE_ID}.aggregator.${ENTITY_NAME}>`,
        ),
      ).toEqual({ bridgeId: BRIDGE_ID, entityName: ENTITY_NAME });
    });
  });

  // #435 headline: the aggregator endpoint itself fails, the path ends at
  // ".aggregator" and there is no entity to blame.
  describe("path ending at the aggregator itself", () => {
    const message = `Error initializing part ${BRIDGE_ID}.aggregator`;

    it("yields no entity", () => {
      expect(EntityIsolationService.parseEndpointPath(message)).toBeNull();
    });

    it("classifies as a construction failure", () => {
      const service = EntityIsolationService as unknown as {
        classifyError(msg: string): string | null;
      };
      expect(service.classifyError(message)).toBe(
        "Endpoint construction failure",
      );
    });

    it("declines isolation without throwing", async () => {
      await expect(
        EntityIsolationService.isolateFromError(new Error(message)),
      ).resolves.toBe(false);
    });
  });

  describe("isolateFromError", () => {
    it("should isolate on Invalid intervalMs", async () => {
      const callback = vi.fn().mockResolvedValue(undefined);
      EntityIsolationService.registerIsolationCallback(BRIDGE_ID, callback);

      const result = await EntityIsolationService.isolateFromError(
        makeError("Invalid intervalMs"),
      );

      expect(result).toBe(true);
      expect(callback).toHaveBeenCalledWith(ENTITY_NAME);

      const isolated = EntityIsolationService.getIsolatedEntities(BRIDGE_ID);
      expect(isolated).toHaveLength(1);
      expect(isolated[0].reason).toContain("Subscription timing error");
      expect(isolated[0].failedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);

      EntityIsolationService.unregisterIsolationCallback(BRIDGE_ID);
    });

    it("classifies the matter.js 0.18 timer wording as a timing error", async () => {
      const callback = vi.fn().mockResolvedValue(undefined);
      EntityIsolationService.registerIsolationCallback(BRIDGE_ID, callback);

      await EntityIsolationService.isolateFromError(
        makeError(
          'Invalid interval for timer "Subscription": NaN; it must be finite and not negative',
        ),
      );

      expect(
        EntityIsolationService.getIsolatedEntities(BRIDGE_ID)[0].reason,
      ).toContain("Subscription timing error");

      EntityIsolationService.unregisterIsolationCallback(BRIDGE_ID);
    });

    it("should isolate on Behaviors have errors", async () => {
      const callback = vi.fn().mockResolvedValue(undefined);
      EntityIsolationService.registerIsolationCallback(BRIDGE_ID, callback);

      const result = await EntityIsolationService.isolateFromError(
        makeError("Behaviors have errors"),
      );

      expect(result).toBe(true);
      expect(callback).toHaveBeenCalledWith(ENTITY_NAME);

      const isolated = EntityIsolationService.getIsolatedEntities(BRIDGE_ID);
      expect(isolated[0].reason).toContain("Behavior initialization failure");

      EntityIsolationService.unregisterIsolationCallback(BRIDGE_ID);
    });

    it("should isolate on TransactionDestroyedError", async () => {
      const callback = vi.fn().mockResolvedValue(undefined);
      EntityIsolationService.registerIsolationCallback(BRIDGE_ID, callback);

      const result = await EntityIsolationService.isolateFromError(
        makeError("TransactionDestroyedError"),
      );

      expect(result).toBe(true);

      const isolated = EntityIsolationService.getIsolatedEntities(BRIDGE_ID);
      expect(isolated[0].reason).toContain("Transaction destroyed");

      EntityIsolationService.unregisterIsolationCallback(BRIDGE_ID);
    });

    it("should isolate on DestroyedDependencyError", async () => {
      const callback = vi.fn().mockResolvedValue(undefined);
      EntityIsolationService.registerIsolationCallback(BRIDGE_ID, callback);

      const result = await EntityIsolationService.isolateFromError(
        makeError("DestroyedDependencyError"),
      );

      expect(result).toBe(true);

      const isolated = EntityIsolationService.getIsolatedEntities(BRIDGE_ID);
      expect(isolated[0].reason).toContain("Dependency destroyed");

      EntityIsolationService.unregisterIsolationCallback(BRIDGE_ID);
    });

    it("should isolate on UninitializedDependencyError", async () => {
      const callback = vi.fn().mockResolvedValue(undefined);
      EntityIsolationService.registerIsolationCallback(BRIDGE_ID, callback);

      const result = await EntityIsolationService.isolateFromError(
        makeError("UninitializedDependencyError"),
      );

      expect(result).toBe(true);

      const isolated = EntityIsolationService.getIsolatedEntities(BRIDGE_ID);
      expect(isolated[0].reason).toContain("Uninitialized dependency");

      EntityIsolationService.unregisterIsolationCallback(BRIDGE_ID);
    });

    it("should isolate on Endpoint storage inaccessible", async () => {
      const callback = vi.fn().mockResolvedValue(undefined);
      EntityIsolationService.registerIsolationCallback(BRIDGE_ID, callback);

      const result = await EntityIsolationService.isolateFromError(
        makeError("Endpoint storage inaccessible"),
      );

      expect(result).toBe(true);

      const isolated = EntityIsolationService.getIsolatedEntities(BRIDGE_ID);
      expect(isolated[0].reason).toContain("Endpoint storage inaccessible");

      EntityIsolationService.unregisterIsolationCallback(BRIDGE_ID);
    });

    it("should isolate on Error initializing part", async () => {
      const callback = vi.fn().mockResolvedValue(undefined);
      EntityIsolationService.registerIsolationCallback(BRIDGE_ID, callback);

      const result = await EntityIsolationService.isolateFromError(
        new Error(
          `Error initializing part ${BRIDGE_ID}.aggregator.${ENTITY_NAME}`,
        ),
      );

      expect(result).toBe(true);
      expect(callback).toHaveBeenCalledWith(ENTITY_NAME);

      const isolated = EntityIsolationService.getIsolatedEntities(BRIDGE_ID);
      expect(isolated[0].reason).toContain("Endpoint construction failure");

      EntityIsolationService.unregisterIsolationCallback(BRIDGE_ID);
    });

    it("should not isolate on unrecognized errors without aggregator path", async () => {
      const result = await EntityIsolationService.isolateFromError(
        new Error("some completely unknown error"),
      );
      expect(result).toBe(false);
    });

    it("should not isolate same entity twice", async () => {
      const callback = vi.fn().mockResolvedValue(undefined);
      EntityIsolationService.registerIsolationCallback(BRIDGE_ID, callback);

      await EntityIsolationService.isolateFromError(
        makeError("Invalid intervalMs"),
      );
      await EntityIsolationService.isolateFromError(
        makeError("Invalid intervalMs"),
      );

      expect(callback).toHaveBeenCalledTimes(1);

      EntityIsolationService.unregisterIsolationCallback(BRIDGE_ID);
    });

    it("records the entity_id the bridge resolves, keyed by the part id (#589)", async () => {
      const callback = vi.fn().mockResolvedValue(undefined);
      EntityIsolationService.registerIsolationCallback(
        BRIDGE_ID,
        callback,
        (name) => (name === ENTITY_NAME ? "light.kuechenlicht" : undefined),
      );

      await EntityIsolationService.isolateFromError(
        makeError("Invalid intervalMs"),
      );

      expect(callback).toHaveBeenCalledWith(ENTITY_NAME);
      expect(
        EntityIsolationService.getIsolatedEntities(BRIDGE_ID).map(
          (f) => f.entityId,
        ),
      ).toEqual(["light.kuechenlicht"]);
      // the diagnostics feed names the same entity
      expect(diagnosticEventBus.getRecentEvents(1)[0]).toMatchObject({
        type: "entity_error",
        entityId: "light.kuechenlicht",
      });
      expect(EntityIsolationService.isIsolated(BRIDGE_ID, ENTITY_NAME)).toBe(
        true,
      );
      EntityIsolationService.clearIsolatedEntity(BRIDGE_ID, ENTITY_NAME);
      expect(EntityIsolationService.getIsolatedEntities(BRIDGE_ID)).toEqual([]);

      EntityIsolationService.unregisterIsolationCallback(BRIDGE_ID);
    });

    it("keeps the part id when the bridge finds no endpoint", async () => {
      EntityIsolationService.registerIsolationCallback(
        BRIDGE_ID,
        vi.fn().mockResolvedValue(undefined),
        () => undefined,
      );

      await EntityIsolationService.isolateFromError(
        makeError("Invalid intervalMs"),
      );

      expect(
        EntityIsolationService.getIsolatedEntities(BRIDGE_ID)[0].entityId,
      ).toBe(ENTITY_NAME);

      EntityIsolationService.unregisterIsolationCallback(BRIDGE_ID);
    });

    it("should clear isolated entities on clearIsolatedEntities", async () => {
      const callback = vi.fn().mockResolvedValue(undefined);
      EntityIsolationService.registerIsolationCallback(BRIDGE_ID, callback);

      await EntityIsolationService.isolateFromError(
        makeError("Invalid intervalMs"),
      );
      expect(
        EntityIsolationService.getIsolatedEntities(BRIDGE_ID),
      ).toHaveLength(1);

      EntityIsolationService.clearIsolatedEntities(BRIDGE_ID);
      expect(
        EntityIsolationService.getIsolatedEntities(BRIDGE_ID),
      ).toHaveLength(0);

      EntityIsolationService.unregisterIsolationCallback(BRIDGE_ID);
    });
  });
});

it.each([
  "living_room",
  "ed5b4f8d-042e-4599-b833-f21da4ededba",
])("isolates endpoints under legacy bridge %s", (bridgeId) => {
  expect(
    EntityIsolationService.parseEndpointPath(
      `Error in reactor<${bridgeId}.aggregator.Lamp.onOff>`,
    ),
  ).toEqual({ bridgeId, entityName: "Lamp" });
});
