import {
  type EntityMappingRequest,
  fitsDeviceType,
} from "@home-assistant-matter-hub/common";
import { Logger } from "@matter/general";
import express from "express";
import {
  type BridgeService,
  settlesWithin,
} from "../services/bridges/bridge-service.js";
import {
  type EntityMappingStorage,
  sanitizeDoorPositionEntity,
} from "../services/storage/entity-mapping-storage.js";

const logger = Logger.get("EntityMappingApi");

// the refresh queues behind any running one, a hung one must not hold the request
const MAPPING_REFRESH_TIMEOUT_MS = 15_000;

// A stored mapping only reaches the endpoints on a device refresh, and the
// registry tick refreshes on HA registry changes only (#580). The mapping is
// saved already, so a failed refresh must not fail the request.
export async function refreshAfterMappingChange(
  bridgeService: BridgeService,
  bridgeId: string,
): Promise<void> {
  const bridge = bridgeService.bridges.find((b) => b.id === bridgeId);
  if (!bridge || bridgeService.isDeleting(bridgeId)) return;
  const failed = (e: unknown) =>
    logger.warn(
      `Refresh of bridge ${bridgeId} after a mapping change failed:`,
      e,
    );
  try {
    const refresh = bridge.refreshDevices();
    if (!(await settlesWithin(refresh, MAPPING_REFRESH_TIMEOUT_MS))) {
      logger.info(
        `Refresh of bridge ${bridgeId} after a mapping change still running after ${MAPPING_REFRESH_TIMEOUT_MS / 1000} s, the stored mapping applies when it finishes`,
      );
      refresh.catch(failed);
    }
  } catch (e) {
    failed(e);
  }
}

export function entityMappingApi(
  mappingStorage: EntityMappingStorage,
  bridgeService: BridgeService,
): express.Router {
  const router = express.Router();

  router.get("/:bridgeId", (req, res) => {
    const { bridgeId } = req.params;
    const mappings = mappingStorage.getMappingsForBridge(bridgeId);
    const bridge = bridgeService.get(bridgeId);
    const names = Object.fromEntries(
      mappings.map((m) => [m.entityId, bridge?.entityNames(m.entityId) ?? {}]),
    );
    res.status(200).json({ bridgeId, mappings, names });
  });

  router.get("/:bridgeId/:entityId", (req, res) => {
    const { bridgeId, entityId } = req.params;
    const mapping = mappingStorage.getMapping(bridgeId, entityId);
    if (mapping) {
      res.status(200).json(mapping);
    } else {
      res.status(404).json({ error: "Mapping not found" });
    }
  });

  router.put("/:bridgeId/:entityId", async (req, res) => {
    const { bridgeId, entityId } = req.params;
    const body = req.body as Partial<EntityMappingRequest>;

    if (!body || typeof body !== "object" || Array.isArray(body)) {
      res.status(400).json({ error: "Expected a mapping object" });
      return;
    }
    if (
      body.doorPositionEntity &&
      !sanitizeDoorPositionEntity(entityId, body.doorPositionEntity)
    ) {
      res.status(400).json({
        error:
          "doorPositionEntity must be a binary_sensor entity id and needs a lock",
      });
      return;
    }
    if (
      [{ ...body, entityId }, ...(body.composedEntities ?? [])].some(
        (e) => !fitsDeviceType(e.entityId, e.matterDeviceType),
      )
    ) {
      res.status(400).json({
        error: "matterDeviceType door_lock needs a lock entity",
      });
      return;
    }
    const config = await mappingStorage.setMapping({
      ...body,
      bridgeId,
      entityId,
    });
    await refreshAfterMappingChange(bridgeService, bridgeId);
    res.status(200).json(config);
  });

  router.delete("/:bridgeId/:entityId", async (req, res) => {
    const { bridgeId, entityId } = req.params;
    await mappingStorage.deleteMapping(bridgeId, entityId);
    await refreshAfterMappingChange(bridgeService, bridgeId);
    res.status(204).send();
  });

  router.delete("/:bridgeId", async (req, res) => {
    const { bridgeId } = req.params;
    await mappingStorage.deleteBridgeMappings(bridgeId);
    await refreshAfterMappingChange(bridgeService, bridgeId);
    res.status(204).send();
  });

  return router;
}
