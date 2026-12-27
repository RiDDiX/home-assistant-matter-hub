import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const repo = fileURLToPath(new URL("../../../", import.meta.url));

const readme = `# Title

### Read this before updating to v1.2.3

- **One**: first
- **Two**: second

### Read this before updating to v1.2.2

First paragraph.

Second paragraph.

## Next
`;

describe.skipIf(process.platform === "win32")(
  "release hint",
  { timeout: 20_000 },
  () => {
    let dir: string;

    beforeAll(() => {
      dir = mkdtempSync(join(tmpdir(), "hamh-release-hint-"));
    });

    afterAll(() => rmSync(dir, { recursive: true, force: true }));

    function run(version: string, file: string) {
      const result = spawnSync(
        "bash",
        [join(repo, ".github/scripts/release-hint.sh"), version, file],
        { encoding: "utf8", timeout: 15_000 },
      );
      expect(result.status, result.stderr).toBe(0);
      return result.stdout;
    }

    function hint(version: string, content: string) {
      const file = join(dir, "README.md");
      writeFileSync(file, content);
      return run(version, file);
    }

    const bullets = `> [!WARNING]
> **Read this before updating to v1.2.3**
>
> - **One**: first
> - **Two**: second
`;

    it("prints a bullet block", () => {
      expect(hint("1.2.3", readme)).toBe(bullets);
    });

    it("keeps blank lines between paragraphs", () => {
      expect(hint("1.2.2", readme)).toBe(`> [!WARNING]
> **Read this before updating to v1.2.2**
>
> First paragraph.
>
> Second paragraph.
`);
    });

    it("ignores CRLF and trailing spaces", () => {
      expect(hint("1.2.3", readme.replace(/\n/g, "\r\n"))).toBe(bullets);
      expect(hint("1.2.3", readme.replace("v1.2.3\n", "v1.2.3  \n"))).toBe(
        bullets,
      );
    });

    it("prints nothing for an unknown version", () => {
      expect(hint("9.9.9", readme)).toBe("");
    });
  },
);
