import { HomeAssistantDomain } from "@home-assistant-matter-hub/common";
import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import i18n from "../../i18n/index.ts";
import { renderWithProviders } from "../../test/render.tsx";
import { FilterValuePicker } from "./FilterValuePicker.tsx";

const areas = [
  { area_id: "wohnzimmer", name: "Living Room" },
  { area_id: "kitchen", name: "Kitchen" },
];

function stubAnswers(...answers: Array<[status: number, body: unknown]>) {
  const fetch = vi.fn(async (_url: string) => {
    const [status, body] = answers.length > 1 ? answers.shift()! : answers[0];
    return new Response(JSON.stringify(body), { status });
  });
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

function renderPicker(type: "area" | "domain", initial: string[] = []) {
  const onChange = vi.fn();
  function Host() {
    const [value, setValue] = useState(initial);
    return (
      <FilterValuePicker
        type={type}
        value={value}
        onChange={(ids) => {
          onChange(ids);
          setValue(ids);
        }}
      />
    );
  }
  renderWithProviders(<Host />);
  return onChange;
}

const optionNames = () =>
  screen.getAllByRole("option").map((option) => option.textContent);

describe("FilterValuePicker", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("shows area names, finds them by id too and hands out ids", async () => {
    stubAnswers([200, areas]);
    const onChange = renderPicker("area");
    const user = userEvent.setup();

    await user.type(await screen.findByRole("combobox"), "wohn");
    expect(optionNames()).toEqual(["Living Room"]);
    await user.click(screen.getByRole("option", { name: "Living Room" }));
    await user.clear(screen.getByRole("combobox"));
    await user.click(screen.getByRole("option", { name: "Kitchen" }));

    expect(onChange).toHaveBeenLastCalledWith(["wohnzimmer", "kitchen"]);
  });

  it("offers only domains the hub supports, sorted by name", async () => {
    stubAnswers([200, { domains: ["binary_sensor", "person", "light"] }]);
    const onChange = renderPicker("domain");
    const user = userEvent.setup();

    await user.click(await screen.findByRole("combobox"));
    expect(optionNames()).toEqual(["Binary sensor", "Light"]);
    await user.click(screen.getByRole("option", { name: "Binary sensor" }));

    expect(onChange).toHaveBeenLastCalledWith(["binary_sensor"]);
  });

  it("has a name for every supported domain", () => {
    for (const domain of Object.values(HomeAssistantDomain)) {
      expect(i18n.exists(`bridgeWizard.domainNames.${domain}`), domain).toBe(
        true,
      );
    }
  });

  it("says so when Home Assistant has no areas", async () => {
    stubAnswers([200, []]);
    renderPicker("area");

    expect(
      await screen.findByText(/No areas found in Home Assistant/),
    ).toHaveTextContent("Or use another filter type above.");
  });

  it.each([
    [
      "a failed request",
      503,
      { error: "not available" },
      "Could not load the list from Home Assistant.",
    ],
    ["an empty answer", 200, [], "No areas found in Home Assistant."],
  ])("loads again on demand after %s", async (_, status, body, text) => {
    stubAnswers([status, body], [200, areas]);
    renderPicker("area", ["kitchen"]);

    expect(await screen.findByRole("alert")).toHaveTextContent(text);
    await userEvent.click(screen.getByRole("button", { name: "Refresh" }));

    expect(await screen.findByRole("combobox")).toBeInTheDocument();
    expect(screen.getByText("Kitchen")).toBeInTheDocument();
  });
});
