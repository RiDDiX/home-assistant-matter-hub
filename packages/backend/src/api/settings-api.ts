import {
  type IgnoredController,
  ignoredControllerKey,
  parseIgnoredController,
  parseIgnoredControllers,
} from "@home-assistant-matter-hub/common";
import { type Request, type Response, Router } from "express";
import type { BridgeService } from "../services/bridges/bridge-service.js";
import { ignoredControllers } from "../services/bridges/ignored-controllers.js";
import {
  type AppSettingsStorage,
  MAX_RECOVERY_INTERVAL_MS,
  MIN_RECOVERY_INTERVAL_MS,
  type RecoverySettings,
} from "../services/storage/app-settings-storage.js";

// Both travel base64 encoded in one header, and Node refuses over 16 KB.
const MAX_LOGIN_LENGTH = 256;

export interface SettingsAuthResponse {
  enabled: boolean;
  username?: string;
  source: "environment" | "storage" | "none";
}

export function settingsApi(
  settingsStorage: AppSettingsStorage,
  bridgeService: BridgeService,
  envAuth?: { username: string; password: string },
  onAuthChange?: () => void,
  allowedWithoutLogin?: (req: Request) => boolean,
): Router {
  const router = Router();

  router.get("/auth", (_req: Request, res: Response<SettingsAuthResponse>) => {
    if (envAuth) {
      res.json({
        enabled: true,
        username: envAuth.username,
        source: "environment",
      });
    } else if (settingsStorage.auth) {
      res.json({
        enabled: true,
        username: settingsStorage.auth.username,
        source: "storage",
      });
    } else {
      res.json({ enabled: false, source: "none" });
    }
  });

  router.put(
    "/auth",
    async (
      req: Request<unknown, unknown, { username: string; password: string }>,
      res: Response<SettingsAuthResponse | { error: string }>,
    ) => {
      if (envAuth) {
        res.status(409).json({
          error:
            "Auth is configured via environment variables and cannot be changed from the UI",
        });
        return;
      }
      const { username, password } = req.body ?? {};
      if (
        typeof username !== "string" ||
        typeof password !== "string" ||
        !username.trim() ||
        !password.trim()
      ) {
        res.status(400).json({ error: "Username and password are required" });
        return;
      }
      if (
        username.length > MAX_LOGIN_LENGTH ||
        password.length > MAX_LOGIN_LENGTH
      ) {
        res.status(400).json({
          error: `The username and password can have at most ${MAX_LOGIN_LENGTH} characters each`,
        });
        return;
      }
      if (/[\p{Cc}\p{Cs}\p{Zl}\p{Zp}]/u.test(username + password)) {
        res.status(400).json({
          error:
            "The username and password cannot contain line breaks or control characters",
        });
        return;
      }
      if (username.includes(":")) {
        res.status(400).json({ error: "The username cannot contain a colon" });
        return;
      }
      // Basic auth compares the raw password, a trimmed one could never log in.
      if (password !== password.trim()) {
        res.status(400).json({
          error: "The password cannot start or end with a space",
        });
        return;
      }
      await settingsStorage.setAuth({
        username: username.trim(),
        password,
      });
      onAuthChange?.();
      res.json({
        enabled: true,
        username: username.trim(),
        source: "storage",
      });
    },
  );

  router.delete(
    "/auth",
    async (
      req: Request,
      res: Response<SettingsAuthResponse | { error: string }>,
    ) => {
      if (envAuth) {
        res.status(409).json({
          error:
            "Auth is configured via environment variables and cannot be changed from the UI",
        });
        return;
      }
      // Without a login this client would get a 403 on its next request.
      if (allowedWithoutLogin && !allowedWithoutLogin(req)) {
        res.status(409).json({
          error:
            "Removing the login from this machine would lock you out. Remove it on the machine running HAMH, or set a new login instead.",
        });
        return;
      }
      await settingsStorage.setAuth(undefined);
      onAuthChange?.();
      res.json({ enabled: false, source: "none" });
    },
  );

  router.get("/recovery", (_req: Request, res: Response<RecoverySettings>) => {
    res.json(settingsStorage.recoverySettings);
  });

  router.put(
    "/recovery",
    async (
      req: Request<unknown, unknown, Partial<RecoverySettings>>,
      res: Response<RecoverySettings | { error: string }>,
    ) => {
      if (!req.body) {
        res.status(400).json({ error: "Expected a settings object" });
        return;
      }
      const next = { ...settingsStorage.recoverySettings };
      const { autoRecoveryEnabled, recoveryIntervalMs } = req.body;
      if (typeof autoRecoveryEnabled === "boolean") {
        next.autoRecoveryEnabled = autoRecoveryEnabled;
      }
      if (typeof recoveryIntervalMs === "number") {
        if (
          recoveryIntervalMs < MIN_RECOVERY_INTERVAL_MS ||
          recoveryIntervalMs > MAX_RECOVERY_INTERVAL_MS
        ) {
          res.status(400).json({
            error: `recoveryIntervalMs must be between ${MIN_RECOVERY_INTERVAL_MS} and ${MAX_RECOVERY_INTERVAL_MS}`,
          });
          return;
        }
        next.recoveryIntervalMs = recoveryIntervalMs;
      }
      await settingsStorage.setRecoverySettings(next);
      bridgeService.applyRecoverySettings(next);
      res.json(next);
    },
  );

  // Controllers every bridge turns away (#565). The bridges close the
  // sessions of a newly ignored controller at once, unless it is pairing a
  // bridge right now. POST adds one and DELETE removes one against the
  // stored list, so two tabs can't overwrite each other. Changes run one
  // after the other.
  let ignoreListWrite: Promise<unknown> = Promise.resolve();
  const changeIgnoreList = (
    res: Response<IgnoredController[] | { error: string }>,
    change: (current: IgnoredController[]) => unknown,
  ) => {
    const run = ignoreListWrite.then(async () => {
      const next = parseIgnoredControllers(
        change(settingsStorage.ignoredControllers),
      );
      if ("error" in next) {
        res.status(400).json({ error: next.error });
        return;
      }
      await settingsStorage.setIgnoredControllers(next.value);
      ignoredControllers.set(next.value);
      res.json(next.value);
    });
    ignoreListWrite = run.catch(() => {});
    return run;
  };

  router.get(
    "/ignored-controllers",
    (_req: Request, res: Response<IgnoredController[]>) => {
      res.json(settingsStorage.ignoredControllers);
    },
  );

  router.post(
    "/ignored-controllers",
    async (
      req: Request<unknown, unknown, unknown>,
      res: Response<IgnoredController[] | { error: string }>,
    ) => {
      const added = parseIgnoredController(req.body);
      if ("error" in added) {
        res.status(400).json({ error: added.error });
        return;
      }
      const key = ignoredControllerKey(
        added.value.compressedFabricId,
        added.value.nodeId,
      );
      await changeIgnoreList(res, (current) => {
        const label =
          added.value.label ??
          current.find(
            (c) => ignoredControllerKey(c.compressedFabricId, c.nodeId) === key,
          )?.label;
        return [
          ...current.filter(
            (c) => ignoredControllerKey(c.compressedFabricId, c.nodeId) !== key,
          ),
          label ? { ...added.value, label } : added.value,
        ];
      });
    },
  );

  router.delete(
    "/ignored-controllers/:compressedFabricId/:nodeId",
    async (
      req: Request<{ compressedFabricId: string; nodeId: string }>,
      res: Response<IgnoredController[] | { error: string }>,
    ) => {
      const removed = parseIgnoredController(req.params);
      if ("error" in removed) {
        res.status(400).json({ error: removed.error });
        return;
      }
      const key = ignoredControllerKey(
        removed.value.compressedFabricId,
        removed.value.nodeId,
      );
      await changeIgnoreList(res, (current) =>
        current.filter(
          (c) => ignoredControllerKey(c.compressedFabricId, c.nodeId) !== key,
        ),
      );
    },
  );

  return router;
}
