import { mkdtempSync, rmSync } from "node:fs";
import type * as http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { LoggerService } from "../core/app/logger.js";
import { WebApi } from "./web-api.js";

// Tests cannot connect from 172.30.32.2, so force the ingress predicate.
const ingress = vi.hoisted(() => ({ forced: false }));
vi.mock("./host-guard.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./host-guard.js")>();
  return {
    ...actual,
    isSupervisorIngress: (
      ...args: Parameters<typeof actual.isSupervisorIngress>
    ) => ingress.forced || actual.isSupervisorIngress(...args),
  };
});

type Credentials = { username: string; password: string };
type Verify = (header: string | undefined) => Promise<boolean> | boolean;

const basic = (decoded: string) =>
  `Basic ${Buffer.from(decoded).toString("base64")}`;

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  ingress.forced = false;
  vi.unstubAllEnvs();
  while (cleanup.length) await cleanup.pop()?.();
});

function settingsStorage(stored?: Credentials, failVerify = false) {
  let current = stored;
  return {
    get auth() {
      return current && { username: current.username };
    },
    async setAuth(credentials: Credentials | undefined) {
      current = credentials;
    },
    async verifyAuth(username: string, password: string) {
      if (failVerify) {
        throw new Error("verify failed");
      }
      return current?.username === username && current?.password === password;
    },
  };
}

async function webApi(
  storage: ReturnType<typeof settingsStorage>,
  envAuth?: Credentials,
  whitelist?: string[],
) {
  const dir = mkdtempSync(join(tmpdir(), "hamh-web-api-auth-"));
  cleanup.push(async () => rmSync(dir, { recursive: true, force: true }));
  const stub = {} as never;
  const api = new WebApi(
    new LoggerService({ level: "error", disableColors: true }),
    { bridges: [] } as never,
    stub,
    stub,
    { bridges: [] } as never,
    stub,
    stub,
    stub,
    stub,
    storage as never,
    stub,
    {
      port: 0,
      whitelist,
      allowedHosts: [],
      version: "test",
      storageLocation: dir,
      basePath: "/",
      auth: envAuth,
    },
  );
  await api.construction;
  return api;
}

describe("WebApi.verifyAuthorization", () => {
  const env = { username: "admin", password: "secret" };
  const stored = { username: "user", password: "pass" };
  const cases: Array<{
    name: string;
    env?: Credentials;
    stored?: Credentials;
    failVerify?: boolean;
    header?: string;
    ok: boolean;
  }> = [
    { name: "no auth configured", ok: true },
    { name: "env ok", env, header: basic("admin:secret"), ok: true },
    { name: "env wrong user", env, header: basic("root:secret"), ok: false },
    {
      name: "env wrong password",
      env,
      header: basic("admin:nope"),
      ok: false,
    },
    { name: "stored ok", stored, header: basic("user:pass"), ok: true },
    { name: "stored wrong", stored, header: basic("user:nope"), ok: false },
    { name: "missing header", env, ok: false },
    { name: "missing header stored", stored, ok: false },
    {
      name: "non-Basic scheme",
      env,
      header: `Bearer ${Buffer.from("admin:secret").toString("base64")}`,
      ok: false,
    },
    {
      name: "Basic without colon",
      env,
      header: basic("adminsecret"),
      ok: false,
    },
    {
      name: "password with a colon",
      env: { username: "admin", password: "se:cr:et" },
      header: basic("admin:se:cr:et"),
      ok: true,
    },
    {
      name: "stored password with a colon",
      stored: { username: "user", password: "a:b" },
      header: basic("user:a:b"),
      ok: true,
    },
    {
      name: "stored verify rejects",
      stored,
      failVerify: true,
      header: basic("user:pass"),
      ok: false,
    },
  ];

  it.each(cases)("$name", async (c) => {
    const api = await webApi(settingsStorage(c.stored, c.failVerify), c.env);
    const verify = (api as unknown as { verifyAuthorization: Verify })
      .verifyAuthorization;
    expect(await verify.call(api, c.header)).toBe(c.ok);
  });
});

// Resolves true on open, or the HTTP status of a refused upgrade.
function upgrade(ws: WebSocket) {
  cleanup.push(async () => ws.terminate());
  return new Promise<true | number>((resolve, reject) => {
    ws.once("open", () => resolve(true));
    ws.once("unexpected-response", (_req, res) => resolve(res.statusCode ?? 0));
    ws.once("error", reject);
  });
}

describe("WebApi auth change", () => {
  it("rejects a username that a Basic login cannot represent", async () => {
    const storage = settingsStorage();
    const api = await webApi(storage);
    await api.start();
    cleanup.push(() => api.dispose());
    const server = (api as unknown as { server: http.Server }).server;
    const host = `127.0.0.1:${(server.address() as AddressInfo).port}`;
    const res = await fetch(`http://${host}/api/settings/auth`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "home:admin", password: "pass" }),
    });
    expect(res.status).toBe(400);
    expect(storage.auth).toBeUndefined();
  });

  it("refuses a padded password and stores a valid one as typed", async () => {
    const storage = settingsStorage();
    const api = await webApi(storage);
    await api.start();
    cleanup.push(() => api.dispose());
    const server = (api as unknown as { server: http.Server }).server;
    const host = `127.0.0.1:${(server.address() as AddressInfo).port}`;
    const put = (password: string) =>
      fetch(`http://${host}/api/settings/auth`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ username: "user", password }),
      });

    const padded = await put(" pass ");
    expect(padded.status).toBe(400);
    expect(await padded.json()).toEqual({
      error: "The password cannot start or end with a space",
    });
    expect(storage.auth).toBeUndefined();

    expect((await put("pa ss")).status).toBe(200);
    const login = await fetch(`http://${host}/api/settings/auth`, {
      headers: { authorization: basic("user:pa ss") },
    });
    expect(login.status).toBe(200);
  });

  it("refuses a login a Basic header cannot carry and keeps the stored one", async () => {
    // Saved before the limit existed, so it has to keep working.
    const stored = { username: "user", password: "a".repeat(300) };
    const api = await webApi(settingsStorage(stored));
    await api.start();
    cleanup.push(() => api.dispose());
    const server = (api as unknown as { server: http.Server }).server;
    const host = `127.0.0.1:${(server.address() as AddressInfo).port}`;
    const authorization = basic(`user:${stored.password}`);
    const put = (username: string, password: string) =>
      fetch(`http://${host}/api/settings/auth`, {
        method: "PUT",
        headers: { authorization, "content-type": "application/json" },
        body: JSON.stringify({ username, password }),
      });

    const unprintable =
      "The username and password cannot contain line breaks or control characters";
    const tooLong =
      "The username and password can have at most 256 characters each";
    for (const [username, password, error] of [
      ["us\ner", "pass", unprintable],
      ["us\0er", "pass", unprintable],
      ["user", "pa\x7fss", unprintable],
      ["user", "pa\u2028ss", unprintable],
      ["us\ud800er", "pass", unprintable],
      ["a".repeat(257), "pass", tooLong],
      ["user", "a".repeat(20_000), tooLong],
    ]) {
      const res = await put(username, password);
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error });
    }
    const login = (header: string) =>
      fetch(`http://${host}/api/settings/auth`, {
        headers: { authorization: header },
      }).then((res) => res.status);
    expect(await login(authorization)).toBe(200);

    const longest = "\u65e5".repeat(256);
    expect((await put(longest, longest)).status).toBe(200);
    expect(await login(basic(`${longest}:${longest}`))).toBe(200);
  });

  it("keeps the login when a remote client asks to remove it", async () => {
    const storage = settingsStorage({ username: "user", password: "pass" });
    const api = await webApi(storage);
    await api.start();
    cleanup.push(() => api.dispose());
    const server = (api as unknown as { server: http.Server }).server;
    const host = `127.0.0.1:${(server.address() as AddressInfo).port}`;
    const remove = (headers: Record<string, string> = {}) =>
      fetch(`http://${host}/api/settings/auth`, {
        method: "DELETE",
        headers: { authorization: basic("user:pass"), ...headers },
      });

    expect((await remove({ "x-forwarded-for": "192.0.2.1" })).status).toBe(409);
    expect(storage.auth).toEqual({ username: "user" });
    expect((await remove()).status).toBe(200);
    expect(storage.auth).toBeUndefined();
  });

  it("drops open sockets when the password is set", async () => {
    const api = await webApi(settingsStorage());
    await api.start();
    cleanup.push(() => api.dispose());
    const server = (api as unknown as { server: http.Server }).server;
    const host = `127.0.0.1:${(server.address() as AddressInfo).port}`;

    const open = new WebSocket(`ws://${host}/api/ws`);
    expect(await upgrade(open)).toBe(true);
    const closed = new Promise((resolve) => open.once("close", resolve));

    const res = await fetch(`http://${host}/api/settings/auth`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "user", password: "pass" }),
    });
    expect(res.status).toBe(200);
    await closed;

    expect(await upgrade(new WebSocket(`ws://${host}/api/ws`))).toBe(401);
  });
});

describe("WebApi ingress with a stored login (#585)", () => {
  const ingressPath = { "x-ingress-path": "/hamh" };
  const lan = { "x-forwarded-for": "192.0.2.1" };

  async function serve() {
    const storage = settingsStorage({ username: "user", password: "pass" });
    const api = await webApi(storage);
    await api.start();
    cleanup.push(() => api.dispose());
    const server = (api as unknown as { server: http.Server }).server;
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const status = (
      method: string,
      path: string,
      headers: Record<string, string>,
    ) => fetch(`${base}${path}`, { method, headers }).then((res) => res.status);
    return { storage, status };
  }

  it("removes the login, so other clients are refused instead of challenged", async () => {
    const { storage, status } = await serve();
    expect(await status("GET", "/api/settings/auth", lan)).toBe(401);
    ingress.forced = true;
    expect(await status("DELETE", "/api/settings/auth", ingressPath)).toBe(200);
    expect(storage.auth).toBeUndefined();
    ingress.forced = false;
    expect(await status("GET", "/api/settings/auth", lan)).toBe(403);
  });

  it("reaches the backup and plugin routes", async () => {
    const { status } = await serve();
    ingress.forced = true;
    expect(await status("GET", "/api/backup/settings", ingressPath)).toBe(200);
    expect(await status("GET", "/api/plugins", ingressPath)).toBe(200);
    // The risky ones answer for the missing input, not for a missing login.
    expect(await status("POST", "/api/backup/restore", ingressPath)).toBe(400);
    expect(await status("POST", "/api/plugins/install", ingressPath)).toBe(400);
  });

  it("keeps the login when a LAN client fakes the ingress header", async () => {
    vi.stubEnv("SUPERVISOR_TOKEN", "token");
    const { storage, status } = await serve();
    expect(
      await status("DELETE", "/api/settings/auth", { ...lan, ...ingressPath }),
    ).toBe(401);
    expect(storage.auth).toEqual({ username: "user" });
  });
});

describe("WebApi login gate for risky routes", () => {
  async function serve(stored?: Credentials, whitelist?: string[]) {
    const api = await webApi(settingsStorage(stored), undefined, whitelist);
    await api.start();
    cleanup.push(() => api.dispose());
    const server = (api as unknown as { server: http.Server }).server;
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }
  const install = (base: string, headers: Record<string, string> = {}) =>
    fetch(`${base}/api/plugins/install`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: "{}",
    });

  it("refuses risky routes to a loopback client without a login", async () => {
    const base = await serve();
    const res = await install(base);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({
      error:
        "Set a login under Settings to use this from this address. The Home Assistant sidebar does not need one.",
    });
    expect(
      (await fetch(`${base}/api/backup/download?includeIdentity=true`)).status,
    ).toBe(403);
    expect((await fetch(`${base}/api/backup/download`)).status).not.toBe(403);
    for (const [method, path] of [
      ["GET", "/api/backup/Download?includeIdentity=true"],
      ["GET", "/api/backup/download/?includeIdentity=true"],
      ["POST", "/api/backup/RESTART"],
      ["POST", "/api/backup/Restore"],
      ["GET", "/api/backup/snapshots/x.zip/download"],
      ["POST", "/api/backup/snapshots/x.zip/restore"],
    ]) {
      expect((await fetch(`${base}${path}`, { method })).status).toBe(403);
    }
    for (const path of ["upload", "uninstall", "install-local", "Install/"]) {
      const res = await fetch(`${base}/api/plugins/${path}`, {
        method: "POST",
      });
      expect(res.status).toBe(403);
    }
    for (const path of [
      "/api/plugins/b/p/enable",
      "/api/plugins/b/p/disable",
      "/api/plugins/b/p/config",
      "/api/plugins/b/p/reset",
      "/api/backup/restore/preview",
    ]) {
      expect(
        (await fetch(`${base}${path}`, { method: "POST" })).status,
      ).not.toBe(403);
    }
    expect((await fetch(`${base}/api/plugins`)).status).toBe(200);
  });

  it("lets the add-on's explicitly whitelisted loopback reach the handler", async () => {
    const base = await serve(undefined, ["127.0.0.1", "::1"]);
    expect((await install(base)).status).toBe(400);
  });

  it("lets ingress through without a login", async () => {
    const base = await serve();
    ingress.forced = true;
    const res = await install(base, { "x-ingress-path": "/hamh" });
    expect(res.status).toBe(400);
  });

  it("stays out of the way once a login is set", async () => {
    const base = await serve({ username: "user", password: "pass" });
    const res = await install(base, { authorization: basic("user:pass") });
    expect(res.status).toBe(400);
  });
});
