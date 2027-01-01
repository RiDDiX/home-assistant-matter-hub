import type {
  EntityCheckResponse,
  EntityCheckRow,
  EntityCheckVerdict,
} from "@home-assistant-matter-hub/common";
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderWithProviders } from "../../test/render.tsx";
import { EntityCheckDialog } from "./EntityCheckDialog.tsx";

const row = (verdict: EntityCheckVerdict): EntityCheckRow => ({
  bridgeId: "b1",
  bridgeName: "Living Room",
  ...verdict,
});

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status });

const answer = (bridges: EntityCheckRow[], name = "Desk"): Response =>
  json(200, {
    entityId: "light.desk",
    name,
    deviceName: "Desk Hub",
    bridges,
  } satisfies EntityCheckResponse);

describe("EntityCheckDialog", { timeout: 20_000 }, () => {
  const check = vi.fn<(url: string) => Promise<Response>>();
  const onEditMapping = vi.fn();

  beforeEach(() => {
    check.mockReset();
    onEditMapping.mockReset();
    vi.stubGlobal("fetch", (url: string) =>
      url.startsWith("api/matter/entity-check/")
        ? check(url)
        : Promise.resolve(json(200, { entities: [] })),
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const renderDialog = () =>
    renderWithProviders(
      <EntityCheckDialog
        open
        onClose={vi.fn()}
        onEditMapping={onEditMapping}
      />,
    );
  const type = (value: string) =>
    fireEvent.change(screen.getByRole("combobox"), { target: { value } });
  const submit = () =>
    fireEvent.click(screen.getByRole("button", { name: "Check" }));
  const run = async (verdict: EntityCheckVerdict) => {
    check.mockResolvedValue(answer([row(verdict)]));
    renderDialog();
    type("light.desk");
    submit();
    expect(await screen.findByText("Living Room")).toBeInTheDocument();
  };

  const fan = { entityId: "fan.air", name: "Purifier" };
  it.each<[EntityCheckVerdict, RegExp, string | undefined]>([
    [{ reason: "exposed" }, /^This bridge exposes it/, undefined],
    [{ reason: "bridge_not_running" }, /is not running/, "/bridges/b1"],
    [{ reason: "disabled_in_ha" }, /Enable it there first/, undefined],
    [{ reason: "hidden_in_ha" }, /hidden in Home/, "/bridges/b1/edit"],
    [{ reason: "not_included" }, /do not select it/, "/bridges/b1/edit"],
    [
      {
        reason: "excluded",
        rule: { type: "pattern", value: "light.*" },
      } as EntityCheckVerdict,
      /leaves it out: pattern: light\.\*$/,
      "/bridges/b1/edit",
    ],
    [
      { reason: "grouped", device: fan },
      /part of Purifier \(fan\.air\) on/,
      undefined,
    ],
    [{ reason: "grouped" }, /nothing on this bridge shows it/, undefined],
    [
      { reason: "failed", detail: "No state in Home Assistant yet" },
      /could not add it: No state in Home Assistant yet$/,
      undefined,
    ],
    [
      { reason: "server_mode_occupied", device: { entityId: "vacuum.x" } },
      /in server mode for vacuum\.x,/,
      undefined,
    ],
    [{ reason: "unknown" }, /cannot tell why/, "/bridges/b1"],
  ])("explains %o", async (verdict, text, href) => {
    await run(verdict);
    expect(screen.getByText(text)).toBeInTheDocument();
    const link = screen.queryByRole("link");
    expect(link?.getAttribute("href")).toBe(href);
    expect(check).toHaveBeenCalledWith("api/matter/entity-check/light.desk");
  });

  it.each([
    "mapping_disabled",
    "unsupported",
  ] as const)("opens the mapping of the entity for %s", async (reason) => {
    await run({ reason });
    fireEvent.click(screen.getByRole("button", { name: "Open mapping" }));
    expect(onEditMapping).toHaveBeenCalledWith("light.desk", "b1");
  });

  it("offers to create a bridge when there is none", async () => {
    check.mockResolvedValue(answer([]));
    renderDialog();
    type("light.desk");
    submit();
    expect(await screen.findByText(/no bridge yet/)).toBeInTheDocument();
    expect(screen.getByRole("link")).toHaveAttribute("href", "/bridges/create");
  });

  it("tells an unknown entity from a failed request", async () => {
    check.mockResolvedValueOnce(json(404, { error: "x" }));
    renderDialog();
    type("light.typo");
    submit();
    expect(
      await screen.findByText(/no entity with the ID "light\.typo"/),
    ).toBeInTheDocument();

    check.mockResolvedValueOnce(json(503, { error: "registry is away" }));
    submit();
    expect(
      await screen.findByText("The check did not work: registry is away"),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Check" })).toBeEnabled();
  });

  it("drops an answer that arrives after another entity was picked", async () => {
    const answers: ((res: Response) => void)[] = [];
    check.mockImplementation(
      () => new Promise((resolve) => answers.push(resolve)),
    );
    renderDialog();
    type("light.slow");
    submit();
    expect(screen.getByRole("button", { name: "Check" })).toBeEnabled();

    type("light.desk");
    submit();
    await waitFor(() => expect(answers).toHaveLength(2));
    await act(async () => answers[1](answer([row({ reason: "exposed" })])));
    expect(await screen.findByText("Desk")).toBeInTheDocument();
    await act(async () =>
      answers[0](answer([row({ reason: "not_included" })], "Slow")),
    );
    expect(screen.getByText("Desk")).toBeInTheDocument();
    expect(screen.queryByText("Slow")).not.toBeInTheDocument();
  });
});
