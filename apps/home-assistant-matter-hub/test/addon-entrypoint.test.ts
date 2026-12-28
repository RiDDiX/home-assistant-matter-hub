import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const entrypoint = fileURLToPath(
  new URL("../addon.docker-entrypoint.sh", import.meta.url),
);

// Options come from OPT_<key> variables. Like bashio, a missing key gives the
// default only when it is non-empty, otherwise "null".
const bashioStub = `
bashio::config() {
  local var="OPT_$1"
  if [ -n "\${!var+x}" ]; then printf '%s\\n' "\${!var}"
  elif [ -n "\${2:-}" ]; then printf '%s\\n' "$2"
  else echo null; fi
}
bashio::config.true() { [ "$(bashio::config "$1")" = "true" ]; }
bashio::log.info() { echo "LOG: $*" >&2; }
bashio::log.warning() { echo "WARN: $*" >&2; }
bashio::app.ingress_port() {
  bashio::config ingress_port 8482
  return "\${OPT_ingress_port_status:-0}"
}
`;

describe.skipIf(process.platform === "win32")(
  "addon entrypoint",
  { timeout: 20_000 },
  () => {
    let dir: string;

    beforeAll(() => {
      dir = mkdtempSync(join(tmpdir(), "hamh-entrypoint-"));
      writeFileSync(join(dir, "bashio.sh"), bashioStub);
      const bin = join(dir, "home-assistant-matter-hub");
      writeFileSync(
        bin,
        '#!/bin/sh\nfor a in "$@"; do echo "$a"; done\necho "TOKEN=$HAMH_HOME_ASSISTANT_ACCESS_TOKEN"\necho "AUTH=$HAMH_HTTP_AUTH_USERNAME:$HAMH_HTTP_AUTH_PASSWORD"\necho "NODE=$NODE_OPTIONS"\n',
      );
      chmodSync(bin, 0o755);
    });

    afterAll(() => rmSync(dir, { recursive: true, force: true }));

    function run(
      options: Record<string, string>,
      nodeOptions?: string,
      status = 0,
    ) {
      const env: Record<string, string> = {
        ...(nodeOptions === undefined ? {} : { NODE_OPTIONS: nodeOptions }),
        PATH: `${dir}:${process.env.PATH}`,
        SUPERVISOR_TOKEN: "supervisor-secret",
      };
      for (const [key, value] of Object.entries(options)) {
        env[`OPT_${key}`] = value;
      }
      const result = spawnSync(
        "bash",
        [
          "-c",
          // bashio runs the script with these shell options
          'set -o errexit -o errtrace -o nounset -o pipefail; source "$1"; source "$2"',
          "bash",
          join(dir, "bashio.sh"),
          entrypoint,
        ],
        { env, encoding: "utf8", timeout: 15_000 },
      );
      expect(result.status, result.stderr).toBe(status);
      const lines = result.stdout.split("\n");
      const args = lines.filter((a) => !/^(TOKEN|AUTH|NODE)=/.test(a));
      const arg = (name: string) =>
        args.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
      return {
        url: arg("home-assistant-url"),
        token: lines.find((a) => a.startsWith("TOKEN="))?.slice(6),
        auth: lines.find((a) => a.startsWith("AUTH="))?.slice(5),
        nodeOptions: lines.find((a) => a.startsWith("NODE="))?.slice(5),
        whitelist: args
          .filter((a) => a.startsWith("--http-ip-whitelist="))
          .map((a) => a.slice(20)),
        args,
        stderr: result.stderr,
      };
    }

    it("uses the Supervisor without the option", () => {
      const r = run({});
      expect(r.url).toBe("http://supervisor/core");
      expect(r.token).toBe("supervisor-secret");
    });

    it("uses the Supervisor with an empty token", () => {
      const r = run({ access_token: "", home_assistant_url: "http://ha:1" });
      expect(r.url).toBe("http://supervisor/core");
      expect(r.token).toBe("supervisor-secret");
    });

    it("uses a set token against Core", () => {
      const r = run({ access_token: "user-token" });
      expect(r.url).toBe("http://127.0.0.1:8123");
      expect(r.token).toBe("user-token");
    });

    it("uses a custom url with the token", () => {
      const r = run({
        access_token: "user-token",
        home_assistant_url: "https://ha.local:8443",
      });
      expect(r.url).toBe("https://ha.local:8443");
      expect(r.token).toBe("user-token");
    });

    it("trims whitespace around the token", () => {
      expect(run({ access_token: "  user-token \n" }).token).toBe("user-token");
      expect(run({ access_token: "user-token\n\n" }).token).toBe("user-token");
    });

    it("falls back to the local url when the url option is empty", () => {
      const r = run({ access_token: "user-token", home_assistant_url: "" });
      expect(r.url).toBe("http://127.0.0.1:8123");
    });

    it("trims whitespace around the url", () => {
      const r = run({
        access_token: "user-token",
        home_assistant_url: " https://ha.local:8443 \n",
      });
      expect(r.url).toBe("https://ha.local:8443");
    });

    it("falls back to the local url when the url is only whitespace", () => {
      const r = run({ access_token: "user-token", home_assistant_url: " \n " });
      expect(r.url).toBe("http://127.0.0.1:8123");
    });

    it("leaves the mDNS interface unset without the option", () => {
      for (const options of [{}, { mdns_network_interface: "" }]) {
        const r = run(options);
        expect(r.args).toContain("--mdns-network-interface=");
        expect(r.args).not.toContain("--mdns-network-interface=null");
      }
    });

    it("passes a set mDNS interface", () => {
      const r = run({ mdns_network_interface: " end0 \n" });
      expect(r.args).toContain("--mdns-network-interface=end0");
    });

    it("keeps the token out of argv", () => {
      const user = run({ access_token: "user-token" });
      expect(user.token).toBe("user-token");
      expect(user.args.join("\n")).not.toContain("user-token");
      const supervisor = run({});
      expect(supervisor.token).toBe("supervisor-secret");
      expect(supervisor.args.join("\n")).not.toContain("supervisor-secret");
    });

    it("never logs the token", () => {
      const r = run({
        access_token: "user-token",
        home_assistant_url: "http://ha:1",
      });
      expect(r.stderr).toContain(
        "LOG: Home Assistant: using the configured access token at http://ha:1",
      );
      expect(r.stderr).not.toContain("user-token");
    });

    it("uses a valid heap_size_mb", () => {
      const r = run({ heap_size_mb: "3072" });
      expect(r.nodeOptions).toBe("--max-old-space-size=3072");
      expect(r.stderr).toContain("heap_size_mb option set, using 3072MB");
    });

    it.each([
      "",
      "0",
      "abc",
      "-512",
      "1.5",
      "12345678",
    ])("computes the heap with heap_size_mb %j", (heap_size_mb) => {
      const r = run({ heap_size_mb });
      const heap = Number(
        r.nodeOptions?.match(/^--max-old-space-size=(\d+)$/)?.[1],
      );
      expect(heap).toBeGreaterThanOrEqual(256);
      expect(heap).toBeLessThanOrEqual(2048);
      expect(r.stderr).toContain(`heap: ${heap}MB`);
      expect(r.stderr).not.toContain("heap_size_mb option set");
    });

    it("lets a heap size in NODE_OPTIONS win", () => {
      const r = run({ heap_size_mb: "3072" }, "--max-old-space-size=1234");
      // node takes the last one
      expect(r.nodeOptions).toBe(
        "--max-old-space-size=3072 --max-old-space-size=1234",
      );
      expect(r.stderr).toContain("NODE_OPTIONS already sets a heap size");
    });

    const closedWarning =
      "WARN: local_api_password is set but allow_local_access is off, the local API stays closed";
    const openWarning =
      "WARN: Local API: http://127.0.0.1:8482 without a password, every process on this host has full control";

    it("keeps the API to the Supervisor while local access is off", () => {
      for (const options of [{}, { allow_local_access: "false" }]) {
        const r = run(options);
        expect(r.args).toContain("--web-port=8482");
        expect(r.whitelist).toEqual(["172.30.32.2"]);
        expect(r.auth).toBe(":");
        expect(r.args.join("\n")).not.toContain("auth");
        expect(r.stderr).not.toContain("Local API");
        expect(r.stderr).not.toContain(closedWarning);
      }
    });

    it("warns about a password while local access is off", () => {
      const r = run({
        allow_local_access: "false",
        local_api_password: "local-secret",
      });
      expect(r.args).toContain("--web-port=8482");
      expect(r.whitelist).toEqual(["172.30.32.2"]);
      expect(r.auth).toBe(":");
      expect(r.args.join("\n")).not.toContain("local-secret");
      expect(r.stderr).toContain(closedWarning);
      expect(r.stderr).not.toContain("local-secret");
    });

    it("opens the API to loopback without a password", () => {
      for (const password of [undefined, "", "   "]) {
        const r = run({
          allow_local_access: "true",
          ...(password === undefined ? {} : { local_api_password: password }),
        });
        expect(r.args).toContain("--web-port=8482");
        expect(r.whitelist).toEqual(["172.30.32.2", "127.0.0.1", "::1"]);
        expect(r.auth).toBe(":");
        expect(r.stderr).toContain(openWarning);
      }
    });

    it("opens the API to loopback with a local password", () => {
      const r = run({
        allow_local_access: "true",
        local_api_password: "local-secret",
      });
      expect(r.args).toContain("--web-port=8482");
      expect(r.whitelist).toEqual(["172.30.32.2", "127.0.0.1", "::1"]);
      expect(r.auth).toBe("hamh:local-secret");
      expect(r.stderr).not.toContain(openWarning);
      expect(r.args.join("\n")).not.toContain("local-secret");
      expect(r.stderr).toContain(
        "LOG: Local API: http://127.0.0.1:8482 with user name hamh",
      );
      expect(r.stderr).not.toContain("local-secret");
    });

    const portError =
      "Could not read the ingress port of the add-on from the Supervisor.";

    it("stops when the ingress port lookup prints nothing", () => {
      const r = run({ ingress_port: "" }, undefined, 1);
      expect(r.stderr).toContain(portError);
      expect(r.args).not.toContain("start");
    });

    it("stops when the ingress port lookup fails", () => {
      const r = run({ ingress_port_status: "1" }, undefined, 1);
      expect(r.stderr).toContain(portError);
      expect(r.args).not.toContain("start");
    });

    describe("anonymous /config guard", () => {
      const guard = readFileSync(entrypoint, "utf8").match(
        /^config_on_anonymous_volume\(\) \{[\s\S]*?^\}$/m,
      )?.[0];

      function onAnonymousVolume(mountinfo: string) {
        const file = join(dir, "mountinfo");
        writeFileSync(file, mountinfo);
        const result = spawnSync(
          "bash",
          ["-c", `${guard}\nconfig_on_anonymous_volume "$1"`, "bash", file],
          { encoding: "utf8", timeout: 15_000 },
        );
        return result.status === 0;
      }

      const root = "1026 1017 259:2 / / rw - ext4 /dev/sda1 rw\n";

      it("fails on an anonymous volume", () => {
        expect(guard).toBeDefined();
        expect(
          onAnonymousVolume(
            `${root}1027 1017 259:2 /var/lib/docker/volumes/${"d7".repeat(32)}/_data /config rw,relatime master:1 - ext4 /dev/sda1 rw\n`,
          ),
        ).toBe(true);
      });

      it("passes on a Supervisor bind", () => {
        expect(
          onAnonymousVolume(
            `${root}1027 1017 259:2 /supervisor/addon_configs/abc_hamh /config rw,relatime master:1 - ext4 /dev/sda1 rw\n`,
          ),
        ).toBe(false);
      });

      it("passes without a /config mount", () => {
        expect(onAnonymousVolume(root)).toBe(false);
      });
    });
  },
);
