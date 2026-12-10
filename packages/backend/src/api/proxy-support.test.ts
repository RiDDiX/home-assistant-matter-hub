import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import express from "express";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { supportProxyPrefix } from "./proxy-support.js";
import { webUi } from "./web-ui.js";

const ingress = "/api/hassio_ingress/abc";
const dist = mkdtempSync(join(tmpdir(), "hamh-proxy-support-"));
let server: Server;
let origin: string;

beforeAll(async () => {
  writeFileSync(join(dist, "index.html"), "<!-- BASE --><!-- /BASE -->");
  const router = express
    .Router()
    .use(supportProxyPrefix)
    .get(["/api/x", "/hamh2/api/x"], ({ baseUrl, url, originalUrl }, res) => {
      res.json({ baseUrl, url, originalUrl });
    })
    .use(webUi(dist));
  server = express().use("/base", router).use(router).listen(0, "127.0.0.1");
  await once(server, "listening");
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  rmSync(dist, { recursive: true, force: true });
});

describe("supportProxyPrefix", () => {
  it.each<[string, Record<string, string>]>([
    ["X-Forwarded-Prefix", { "x-forwarded-prefix": ingress }],
    ["X-Ingress-Path", { "x-ingress-path": ingress }],
    [
      "both headers with the same prefix",
      { "x-forwarded-prefix": ingress, "x-ingress-path": ingress },
    ],
    [
      "both headers with different prefixes",
      { "x-forwarded-prefix": ingress, "x-ingress-path": "/old" },
    ],
  ])("serves the UI with the base href from %s", async (_, headers) => {
    const res = await fetch(`${origin}/`, { headers });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(`<base href='${ingress}/' />`);
  });

  it.each<{
    name: string;
    path: string;
    headers?: Record<string, string>;
    baseUrl: string;
    url: string;
  }>([
    {
      name: "a stripped URL with a path-like query",
      path: "/api/x?next=a//b/../c",
      headers: { "x-forwarded-prefix": "hamh/" },
      baseUrl: "/hamh",
      url: "/api/x?next=a//b/../c",
    },
    {
      name: "a legacy unstripped URL",
      path: "/hamh/api/x?next=a//b/../c",
      headers: { "x-forwarded-prefix": "/hamh" },
      baseUrl: "/hamh",
      url: "/api/x?next=a//b/../c",
    },
    {
      name: "a route with a matching partial segment",
      path: "/hamh2/api/x",
      headers: { "x-forwarded-prefix": "/hamh" },
      baseUrl: "/hamh",
      url: "/hamh2/api/x",
    },
    {
      name: "an ingress path that matches the first route segment",
      path: "/api/x",
      headers: { "x-ingress-path": "/api" },
      baseUrl: "/api",
      url: "/api/x",
    },
    {
      name: "a configured mount with an encoded proxy prefix",
      path: "/base/api/x",
      headers: { "x-forwarded-prefix": "/a%20b/~c.d_e-f" },
      baseUrl: "/a%20b/~c.d_e-f/base",
      url: "/api/x",
    },
    {
      name: "a direct request",
      path: "/api/x?next=a//b/../c",
      baseUrl: "",
      url: "/api/x?next=a//b/../c",
    },
  ])("preserves routing for $name", async ({ path, headers, baseUrl, url }) => {
    const res = await fetch(`${origin}${path}`, { headers });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      baseUrl,
      url,
      originalUrl: baseUrl + url,
    });
  });

  it.each([
    ["x-forwarded-prefix", "/a, /b"],
    ["x-forwarded-prefix", "/invalid%"],
    ["x-forwarded-prefix", "/invalid%C3"],
    ["x-ingress-path", "/a'><script>"],
  ])("rejects %s with invalid value %j", async (header, prefix) => {
    const res = await fetch(`${origin}/`, { headers: { [header]: prefix } });
    expect(res.status).toBe(400);
    expect(res.headers.get("content-type")).toMatch(/^text\/plain/);
  });
});
