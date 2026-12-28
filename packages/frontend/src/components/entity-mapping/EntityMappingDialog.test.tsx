import type { EntityMappingConfig } from "@home-assistant-matter-hub/common";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderWithProviders } from "../../test/render.tsx";
import { EntityMappingDialog } from "./EntityMappingDialog.tsx";

function render(domain: string, currentMapping: EntityMappingConfig) {
  const onSave = vi.fn();
  renderWithProviders(
    <EntityMappingDialog
      open
      entityId={currentMapping.entityId}
      domain={domain}
      currentMapping={currentMapping}
      onSave={onSave}
      onClose={vi.fn()}
    />,
  );
  return onSave;
}

const save = () => screen.getByRole("button", { name: "Save" });

// The first render of the full dialog runs past 5 s under full suite load.
describe("EntityMappingDialog", { timeout: 20_000 }, () => {
  beforeEach(() => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: false, status: 404, json: async () => ({}) })),
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("blocks Save on an invalid vendor id and still clears on empty", async () => {
    const onSave = render("light", {
      entityId: "light.kitchen",
      customVendorId: 0x115f,
    });
    const field = screen.getByRole("textbox", { name: "Custom Vendor ID" });

    fireEvent.change(field, { target: { value: "115F" } });
    expect(field).toHaveAttribute("aria-invalid", "true");
    expect(save()).toBeDisabled();

    fireEvent.change(field, { target: { value: "" } });
    expect(save()).toBeEnabled();
    fireEvent.click(save());
    await waitFor(() => expect(onSave).toHaveBeenCalled());
    expect(onSave.mock.calls[0][0].customVendorId).toBeUndefined();
  });

  it("blocks Save while an area data draft is invalid JSON", () => {
    render("vacuum", {
      entityId: "vacuum.robot",
      customServiceAreas: [{ name: "Kitchen", service: "script.clean" }],
    });

    fireEvent.change(
      screen.getByRole("textbox", { name: "Data (JSON, optional)" }),
      { target: { value: "{bad" } },
    );
    expect(save()).toBeDisabled();
  });

  it("saves the suction-while-cleaning switch for a vacuum", async () => {
    const onSave = render("vacuum", { entityId: "vacuum.robot" });
    fireEvent.click(
      screen.getByRole("switch", {
        name: /change the suction while the vacuum is cleaning/,
      }),
    );
    fireEvent.click(save());
    await waitFor(() => expect(onSave).toHaveBeenCalled());
    expect(onSave.mock.calls[0][0].vacuumDirectModeChange).toBe(true);
  });

  it.each([
    ["lock.front", undefined, "binary_sensor.front_door"],
    ["light.kitchen", undefined, undefined],
    ["switch.relay", "door_lock", undefined],
  ] as const)("saves the door contact of %s with type %s as %s", async (entityId, matterDeviceType, expected) => {
    const onSave = render(entityId.split(".")[0], {
      entityId,
      matterDeviceType,
      doorPositionEntity: "binary_sensor.front_door",
    });
    fireEvent.click(save());
    await waitFor(() => expect(onSave).toHaveBeenCalled());
    expect(onSave.mock.calls[0][0].doorPositionEntity).toBe(expected);
    // Door Lock on a non-lock is never sent, the backend refuses it
    expect(onSave.mock.calls[0][0].matterDeviceType).toBeUndefined();
  });

  it.each([
    ["lock.front", true],
    ["switch.relay", false],
  ])("offers Door Lock for %s: %s", (entityId, offered) => {
    render(entityId.split(".")[0], {
      entityId,
      composedEntities: [{ entityId }],
    });
    // the primary type first, then the one of the sub-entity
    for (const index of [0, 1]) {
      const select = screen
        .getAllByRole("combobox", { hidden: true })
        .filter((e) => e.getAttribute("aria-haspopup") === "listbox")
        .filter((e) => e.tagName !== "INPUT")[index];
      fireEvent.mouseDown(select);
      const listbox = screen.getByRole("listbox");
      expect(within(listbox).getByText("Window Covering")).toBeInTheDocument();
      expect(within(listbox).queryAllByText("Door Lock")).toHaveLength(
        offered ? 1 : 0,
      );
      fireEvent.click(within(listbox).getByText("Window Covering"));
    }
  });

  it("drops Door Lock when the entity changes to another domain", async () => {
    const onSave = render("lock", {
      entityId: "lock.front",
      composedEntities: [
        { entityId: "lock.back", matterDeviceType: "door_lock" },
      ],
    });
    fireEvent.change(screen.getByRole("combobox", { name: "Entity ID" }), {
      target: { value: "switch.relay" },
    });
    fireEvent.click(save());
    await waitFor(() => expect(onSave).toHaveBeenCalled());
    expect(onSave.mock.calls[0][0].composedEntities).toEqual([
      { entityId: "switch.relay", matterDeviceType: undefined },
    ]);
  });

  it.each([
    "fan",
    "air_purifier",
  ] as const)("shows the wind presets of a fan mapped as %s", (matterDeviceType) => {
    render("fan", {
      entityId: "fan.purifier",
      matterDeviceType,
      fanWindPresets: { natural: ["Breeze"] },
    });
    expect(screen.getByDisplayValue("Breeze")).toBeInTheDocument();
  });

  it("keeps the fan speed tag row mounted while its option is typed", () => {
    render("vacuum", { entityId: "vacuum.robot" });
    fireEvent.click(screen.getByRole("button", { name: "Add Tag Mapping" }));
    const option = screen.getByRole("textbox", {
      name: "HA Option (e.g. Max+)",
    });

    fireEvent.change(option, { target: { value: "T" } });

    // A remount would replace the input and drop the focus mid-word.
    expect(option).toBeInTheDocument();
    expect(option).toHaveValue("T");
  });

  it("blocks adding a mapping for an entity that already has one", () => {
    const stored: EntityMappingConfig = {
      entityId: "light.kitchen",
      customName: "Kitchen",
    };
    const onEditExisting = vi.fn();
    renderWithProviders(
      <EntityMappingDialog
        open
        entityId=""
        domain=""
        onSave={vi.fn()}
        onClose={vi.fn()}
        existingMappings={[stored]}
        onEditExisting={onEditExisting}
      />,
    );

    fireEvent.change(screen.getByRole("combobox", { name: "Entity ID" }), {
      target: { value: "light.kitchen" },
    });

    expect(
      screen.getByText(/This entity already has a mapping/),
    ).toBeInTheDocument();
    expect(save()).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Edit existing" }));
    expect(onEditExisting).toHaveBeenCalledWith(stored);
  });
});
