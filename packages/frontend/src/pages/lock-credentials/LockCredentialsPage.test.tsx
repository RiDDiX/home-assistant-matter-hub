import { act, fireEvent, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderWithProviders } from "../../test/render.tsx";
import { LockCredentialsPage } from "./LockCredentialsPage.tsx";

const api = vi.hoisted(() => ({
  fetchLockCredentials: vi.fn(),
  updateLockCredential: vi.fn(),
  deleteLockCredential: vi.fn(),
  renameLockCredential: vi.fn(),
  toggleLockCredentialEnabled: vi.fn(),
}));
vi.mock("../../api/lock-credentials.ts", () => api);
// the MUI autocomplete and its entity search are not under test and slow
vi.mock("../../components/entity-mapping/EntityAutocomplete.tsx", () => ({
  EntityAutocomplete: (props: {
    value: string;
    onChange: (value: string) => void;
    label: string;
  }) => (
    <input
      aria-label={props.label}
      value={props.value}
      onChange={(e) => props.onChange(e.target.value)}
    />
  ),
}));

describe("LockCredentialsPage", () => {
  beforeEach(() => {
    api.fetchLockCredentials.mockResolvedValue({
      credentials: [
        {
          entityId: "lock.front",
          slot: 1,
          enabled: true,
          createdAt: 1,
          updatedAt: 1,
          hasPinCode: true,
        },
      ],
    });
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  // #589: each lock shows its HA name, device and area next to the entity_id
  it("names the lock behind each credential", async () => {
    api.fetchLockCredentials.mockResolvedValue({
      credentials: [
        {
          entityId: "lock.front",
          slot: 1,
          enabled: true,
          createdAt: 1,
          updatedAt: 1,
          hasPinCode: true,
        },
      ],
      names: {
        "lock.front": {
          name: "Front Door",
          deviceName: "Nuki",
          areaName: "Hall",
        },
      },
    });
    renderWithProviders(<LockCredentialsPage />);

    expect(
      await screen.findByText("Front Door (lock.front)"),
    ).toBeInTheDocument();
    expect(screen.getByText("Nuki · Hall")).toBeInTheDocument();
  });

  it("shows the server's reason when a change is refused", async () => {
    api.toggleLockCredentialEnabled.mockRejectedValue(
      new Error("Cannot switch a keypad PIN"),
    );
    renderWithProviders(<LockCredentialsPage />);
    await screen.findByText("lock.front");

    await act(async () => {
      fireEvent.click(screen.getByLabelText("Enabled: lock.front"));
    });

    expect(screen.getByText("Cannot switch a keypad PIN")).toBeInTheDocument();
  });

  it("refuses to add over a lock that already has a PIN", async () => {
    renderWithProviders(<LockCredentialsPage />);
    await screen.findByText("lock.front");

    fireEvent.click(screen.getByText("Add Lock Credential"));
    fireEvent.change(screen.getByLabelText("Lock Entity ID"), {
      target: { value: "lock.front" },
    });
    fireEvent.change(screen.getByLabelText("PIN Code"), {
      target: { value: "4321" },
    });
    await act(async () => {
      fireEvent.click(screen.getByText("Save"));
    });

    expect(
      screen.getByText(
        "This lock already has a PIN. Select it in the list to change it.",
      ),
    ).toBeInTheDocument();
    expect(api.updateLockCredential).not.toHaveBeenCalled();
  });
});
