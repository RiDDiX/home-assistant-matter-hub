import {
  bridgeTemplates,
  HomeAssistantMatcherType,
} from "@home-assistant-matter-hub/common";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useLocation } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as bridgesApi from "../../api/bridges.ts";
import { renderWithProviders } from "../../test/render.tsx";
import { BridgeWizard } from "./BridgeWizard.tsx";

vi.mock("../../api/bridges.ts");
vi.mock("../../routes.tsx", () => ({
  navigation: { bridge: (id: string) => `/bridges/${id}` },
}));
// the svgr brand icons do not load under vitest
vi.mock("./ControllerIcon.tsx", () => ({ ControllerIcon: () => null }));

// by text, role queries over the whole dialog add up to seconds here
const click = (name: string | RegExp) =>
  fireEvent.click(screen.getByText(name, { selector: "button, button *" }));

function enterName(value = "Test") {
  fireEvent.change(screen.getByLabelText("Bridge Name"), { target: { value } });
}

const answers: Record<string, unknown> = {
  "api/matter/areas": [
    { area_id: "wohnzimmer", name: "Living Room" },
    { area_id: "kitchen", name: "Kitchen" },
  ],
  "api/matter/filter-values": { domains: ["light", "person", "switch"] },
  "api/matter/labels": [{ label_id: "matter", name: "Matter" }],
  "api/matter/filter-preview": {
    total: 7,
    domains: { light: 7 },
    entities: [],
    truncated: false,
  },
};

const previews = () =>
  vi
    .mocked(fetch)
    .mock.calls.filter(([url]) => url === "api/matter/filter-preview")
    .map(([, init]) => JSON.parse(String(init?.body)));

async function pick(...names: string[]) {
  await userEvent.click(await screen.findByRole("combobox"));
  for (const name of names) {
    await userEvent.click(await screen.findByRole("option", { name }));
  }
}

function Location() {
  return <output>{useLocation().pathname}</output>;
}

async function created() {
  click("Create Bridge");
  await waitFor(() => expect(bridgesApi.createBridge).toHaveBeenCalled());
  return vi.mocked(bridgesApi.createBridge).mock.calls[0][0];
}

// Multi-step dialog flow, past 5 s under full suite load.
describe("BridgeWizard", { timeout: 20_000 }, () => {
  beforeEach(() => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        const body = answers[url.split("?")[0]];
        return new Response(JSON.stringify(body ?? {}), {
          status: body ? 200 : 404,
        });
      }),
    );
    vi.mocked(bridgesApi.createBridge).mockImplementation(
      async (req) =>
        ({ ...req, id: `id-${req.name}` }) as Awaited<
          ReturnType<typeof bridgesApi.createBridge>
        >,
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  function render() {
    const onClose = vi.fn();
    const onComplete = vi.fn();
    renderWithProviders(
      <>
        <BridgeWizard open onClose={onClose} onComplete={onComplete} />
        <Location />
      </>,
    );
    return { onClose, onComplete };
  }

  function toFilterStep() {
    click("Skip Template");
    click("Skip");
    enterName();
    click("Next");
  }

  function toReview() {
    enterName();
    click("Next");
    click("Next");
    click("Next");
  }

  it("drops a controller profile's flags when it is deselected", async () => {
    render();
    click("Skip Template");
    click(/^Amazon Alexa/);
    click(/^Amazon Alexa/);
    click("Skip");
    toReview();

    expect(screen.queryByText("Auto Force Sync")).not.toBeInTheDocument();
    expect((await created()).featureFlags).toBeUndefined();
  });

  it("replaces the old profile's flags when switching profiles", async () => {
    render();
    click("Skip Template");
    click(/^Amazon Alexa/);
    click(/^Apple Home/);
    click("Next");
    toReview();

    const flags = (await created()).featureFlags;
    expect(flags?.autoComposedDevices).toBe(true);
    expect(flags?.autoForceSync).toBeUndefined();
    expect(flags?.coverUseHomeAssistantPercentage).toBeUndefined();
  });

  it("lets the port field be cleared and blocks Next on a bad port", () => {
    render();
    click("Skip Template");
    click("Skip");
    enterName();
    const port = screen.getByRole("spinbutton", { name: "Port" });

    fireEvent.change(port, { target: { value: "" } });
    expect(port).toHaveValue(null);
    expect(
      screen.getByText("Enter a port between 1 and 65535."),
    ).toBeInTheDocument();
    click("Next");
    expect(
      screen.getByRole("spinbutton", { name: "Port" }),
    ).toBeInTheDocument();

    fireEvent.change(port, { target: { value: "70000" } });
    expect(
      screen.getByText("Enter a port between 1 and 65535."),
    ).toBeInTheDocument();
    click("Next");
    expect(
      screen.getByRole("spinbutton", { name: "Port" }),
    ).toBeInTheDocument();

    fireEvent.change(port, { target: { value: "5541" } });
    click("Next");
    expect(
      screen.queryByRole("spinbutton", { name: "Port" }),
    ).not.toBeInTheDocument();
  });

  it("resets a domain filter when the template is deselected", async () => {
    const template = bridgeTemplates.find((t) => !t.featureFlags?.serverMode);
    if (!template) throw new Error("no bridged template");
    render();
    click("Skip Template");
    click("Skip");
    enterName();
    click("Next");
    click("Domain");
    click("Back");
    click("Back");
    click("Back");
    fireEvent.click(screen.getByText(template.name));
    fireEvent.click(screen.getByText(template.name));
    click("Skip Template");
    click("Skip");
    toReview();

    expect((await created()).filter.include).toEqual([
      { type: HomeAssistantMatcherType.Pattern, value: "*" },
    ]);
  });

  describe("filter preview", () => {
    const setups: Array<[string, () => void | Promise<void>, unknown]> = [
      [
        "pattern",
        () => {
          toFilterStep();
          fireEvent.click(
            screen.getByLabelText("Include all entities (wildcard)"),
          );
          fireEvent.change(screen.getByLabelText("Entity Filters"), {
            target: { value: "light.*, switch.a" },
          });
          fireEvent.change(screen.getByLabelText(/^Exclude Patterns/), {
            target: { value: "light.b" },
          });
        },
        {
          include: [
            { type: "pattern", value: "light.*" },
            { type: "pattern", value: "switch.a" },
          ],
          exclude: [{ type: "pattern", value: "light.b" }],
        },
      ],
      [
        "domain",
        async () => {
          toFilterStep();
          click("Domain");
          await pick("Light", "Switch");
        },
        {
          include: [
            { type: "domain", value: "light" },
            { type: "domain", value: "switch" },
          ],
          exclude: [],
        },
      ],
      [
        "area",
        async () => {
          toFilterStep();
          click("Area");
          await pick("Living Room");
        },
        { include: [{ type: "area", value: "wohnzimmer" }], exclude: [] },
      ],
      [
        "label",
        async () => {
          toFilterStep();
          click("Label");
          fireEvent.click(await screen.findByText("Matter"));
        },
        {
          include: [
            { type: "entity_label", value: "matter" },
            { type: "device_label", value: "matter" },
          ],
          exclude: [],
        },
      ],
      [
        "template",
        () => {
          fireEvent.click(screen.getByText("All Sensors"));
          click("Next");
          click("Skip");
          click("Next");
        },
        {
          include: [
            { type: "domain", value: "sensor" },
            { type: "domain", value: "binary_sensor" },
          ],
          exclude: [],
        },
      ],
      [
        "server mode",
        () => {
          fireEvent.click(screen.getByText("Robot Vacuum (Server Mode)"));
          click("Next");
          click("Skip");
          click("Next");
          fireEvent.change(screen.getByLabelText("Entity ID"), {
            target: { value: "vacuum.roborock" },
          });
        },
        {
          include: [{ type: "pattern", value: "vacuum.roborock" }],
          exclude: [],
        },
      ],
    ];

    it.each(
      setups,
    )("asks once for the matchers that create sends (%s)", async (_, setup, filter) => {
      render();
      await setup();
      expect(
        await screen.findByText("7 entities match", {}, { timeout: 3000 }),
      ).toBeVisible();

      click("Next");
      expect(screen.getByText("7 entities match")).not.toBeVisible();
      click("Next");
      expect(screen.getByText("7 entities match")).toBeVisible();

      expect((await created()).filter).toEqual(filter);
      expect(previews().pop()).toEqual(filter);
      // longer than the debounce, a second request would show up by now
      await new Promise((resolve) => setTimeout(resolve, 1000));
      expect(previews()).toHaveLength(1);
    });

    it("asks again with hidden entities once the flag is on", async () => {
      render();
      toFilterStep();
      click("Next");
      fireEvent.click(screen.getByLabelText("Include Hidden Entities"));
      click("Next");

      await waitFor(
        () => expect(previews().pop()?.includeHiddenEntities).toBe(true),
        { timeout: 3000 },
      );
    });

    it.each([
      ["Domain", "Enter at least one value for the filter."],
      ["Area", "Enter at least one value for the filter."],
      ["Label", "Select at least one label, or switch the filter type."],
    ])("blocks an empty %s selection, says why and previews nothing", async (type, message) => {
      render();
      toFilterStep();
      click(type);
      click("Next");

      expect(await screen.findByText(message)).toBeInTheDocument();
      expect(screen.getByRole("button", { name: type })).toBeInTheDocument();
      expect(
        screen.queryByRole("button", { name: "Preview Matching Entities" }),
      ).not.toBeInTheDocument();
    });

    it("does not expose everything when server mode follows a picked area", async () => {
      render();
      toFilterStep();
      click("Area");
      await pick("Kitchen");
      click("Back");
      fireEvent.click(screen.getByLabelText("Server Mode (standalone device)"));
      click("Next");
      click("Next");

      expect(
        screen.getByText("Enter at least one value for the filter."),
      ).toBeInTheDocument();
    });

    it("does not carry the filter error over to the review", async () => {
      render();
      toFilterStep();
      click("Area");
      click("Next");
      await pick("Kitchen");
      click("Next");
      click("Next");

      expect(screen.getByText("Include: area:kitchen")).toBeInTheDocument();
      expect(
        screen.queryByText("Enter at least one value for the filter."),
      ).not.toBeInTheDocument();
    });
  });

  describe("after creating", () => {
    // the open dialog hides the rest of the page
    const location = () =>
      screen.getByRole("status", { hidden: true }).textContent;

    function fillAndReview(name: string) {
      click("Skip Template");
      click("Skip");
      enterName(name);
      click("Next");
      click("Next");
      click("Next");
    }

    it("goes to the page of a single bridge", async () => {
      const { onClose, onComplete } = render();
      fillAndReview("One");
      click("Create Bridge");

      await waitFor(() => expect(location()).toBe("/bridges/id-One"));
      expect(onComplete).toHaveBeenCalledOnce();
      expect(onClose).toHaveBeenCalledOnce();
    });

    it("lists several bridges with a link to each pairing page", async () => {
      const { onClose, onComplete } = render();
      fillAndReview("One");
      click("Add Another");
      await screen.findByText("Skip Template");
      fillAndReview("Two");
      click("Create Bridge");

      const dialog = await screen.findByRole("dialog", {
        name: "2 bridges created in this session",
      });
      expect(onComplete).toHaveBeenCalledOnce();
      expect(onClose).not.toHaveBeenCalled();
      expect(location()).toBe("/");
      expect(
        within(dialog)
          .getAllByRole("link")
          .map((link) => link.getAttribute("href")),
      ).toEqual(["/bridges/id-One", "/bridges/id-Two"]);

      fireEvent.click(within(dialog).getByRole("link", { name: /^Two/ }));
      expect(location()).toBe("/bridges/id-Two");
      expect(onClose).toHaveBeenCalledOnce();
    });

    it("still shows a created bridge when the next one is cancelled", async () => {
      const { onClose, onComplete } = render();
      fillAndReview("One");
      click("Add Another");
      await screen.findByText("Skip Template");
      click("Cancel");

      expect(
        await screen.findByRole("link", { name: /^One/ }),
      ).toBeInTheDocument();
      expect(onComplete).toHaveBeenCalledOnce();
      expect(onClose).not.toHaveBeenCalled();
    });

    it("stays on the review step when creating fails", async () => {
      vi.mocked(bridgesApi.createBridge).mockRejectedValue(
        new Error("Port 5540 is in use"),
      );
      const { onClose, onComplete } = render();
      fillAndReview("One");
      click("Create Bridge");

      expect(await screen.findByText("Port 5540 is in use")).toBeVisible();
      expect(
        screen.getByText("Review your bridge configuration:"),
      ).toBeVisible();
      expect(location()).toBe("/");
      expect(onClose).not.toHaveBeenCalled();
      expect(onComplete).not.toHaveBeenCalled();
    });
  });
});
