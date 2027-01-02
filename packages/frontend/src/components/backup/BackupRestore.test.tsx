import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as backupApi from "../../api/backup.js";
import { renderWithProviders } from "../../test/render.tsx";
import { BackupRestore } from "./BackupRestore.tsx";

vi.mock("../../api/backup.js");

describe("BackupRestore retention field", { timeout: 20_000 }, () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(backupApi.fetchBackupSnapshots).mockResolvedValue([]);
    vi.mocked(backupApi.fetchBackupSettings).mockResolvedValue({
      autoBackup: true,
      backupRetentionCount: 5,
    });
    vi.mocked(backupApi.updateBackupSettings).mockImplementation(
      async (changes) => ({
        autoBackup: true,
        backupRetentionCount: changes.backupRetentionCount ?? 5,
      }),
    );
  });

  it("saves once on blur, not on every keystroke", async () => {
    renderWithProviders(<BackupRestore />);
    const field = await screen.findByLabelText("Keep Backups");

    fireEvent.change(field, { target: { value: "1" } });
    fireEvent.change(field, { target: { value: "10" } });
    expect(backupApi.updateBackupSettings).not.toHaveBeenCalled();

    fireEvent.blur(field);
    expect(backupApi.updateBackupSettings).toHaveBeenCalledTimes(1);
    expect(backupApi.updateBackupSettings).toHaveBeenCalledWith({
      backupRetentionCount: 10,
    });
  });

  it("can be cleared while typing and snaps back when left invalid", async () => {
    renderWithProviders(<BackupRestore />);
    const field = await screen.findByLabelText("Keep Backups");

    fireEvent.change(field, { target: { value: "" } });
    expect(field).toHaveValue(null);

    fireEvent.blur(field);
    expect(backupApi.updateBackupSettings).not.toHaveBeenCalled();
    expect(await screen.findByDisplayValue("5")).toBe(field);
  });
});

describe("BackupRestore identity warnings", { timeout: 20_000 }, () => {
  const existsHint =
    /Matter identity of Living Room is not restored: the bridge already exists here/;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(backupApi.fetchBackupSnapshots).mockResolvedValue([
      {
        filename: "hamh-auto.zip",
        version: "2.2.0",
        createdAt: "2026-12-01T00:00:00Z",
        sizeBytes: 1024,
        auto: true,
      },
    ]);
    vi.mocked(backupApi.fetchBackupSettings).mockResolvedValue({
      autoBackup: true,
      backupRetentionCount: 5,
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("warns after a restore that left an identity behind", async () => {
    vi.mocked(backupApi.restoreBackupSnapshot).mockResolvedValue({
      bridgesRestored: 1,
      bridgesSkipped: 0,
      mappingsRestored: 0,
      identitiesRestored: 0,
      identitiesSkipped: [
        { bridgeId: "b2", name: "Garage", reason: "missing" },
      ],
      errors: [],
      restartRequired: false,
    });
    renderWithProviders(<BackupRestore />);
    fireEvent.click(await screen.findByLabelText("Restore"));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Restore" }));

    const alert = await screen.findByText(
      "The backup has no Matter identity for Garage. Pair these bridges again.",
    );
    expect(alert.closest(".MuiAlert-standardWarning")).not.toBeNull();
  });

  it("names an existing bridge before and after an upload restore", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "api/backup/restore/preview") {
        return {
          ok: true,
          json: async () => ({
            version: 2,
            createdAt: "2026-12-01T00:00:00Z",
            includesIdentity: true,
            includesAppData: false,
            bridges: [
              {
                id: "b1",
                name: "Living Room",
                port: 5540,
                exists: true,
                hasMappings: false,
                mappingCount: 0,
              },
            ],
          }),
        };
      }
      return {
        ok: true,
        json: async () => ({
          bridgesRestored: 0,
          bridgesSkipped: 1,
          mappingsRestored: 0,
          identitiesRestored: 0,
          identitiesSkipped: [
            { bridgeId: "b1", name: "Living Room", reason: "exists" },
          ],
          errors: [],
        }),
      };
    });
    vi.stubGlobal("fetch", fetchMock);
    const { container } = renderWithProviders(<BackupRestore />);
    const input = container.querySelector('input[type="file"]');
    if (!input) throw new Error("no file input");
    fireEvent.change(input, {
      target: { files: [new File(["zip"], "backup.zip")] },
    });

    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText(existsHint)).toBeInTheDocument();
    fireEvent.click(
      within(dialog).getByLabelText("Overwrite existing bridges"),
    );
    expect(within(dialog).queryByText(existsHint)).toBeNull();
    fireEvent.click(
      within(dialog).getByLabelText("Overwrite existing bridges"),
    );

    fireEvent.click(within(dialog).getByRole("button", { name: "Restore" }));
    const alert = await screen.findByText(existsHint);
    expect(alert.closest(".MuiAlert-standardWarning")).not.toBeNull();
    expect(alert.textContent).toContain(
      'restore with "Overwrite existing bridges" turned on',
    );
  });

  it("names the saved devices that have no match here", async () => {
    const bridge = { port: 5540, hasMappings: false, mappingCount: 0 };
    const missing = ["light.desk", "light.sofa"];
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: true,
        json: async () => ({
          version: 2,
          createdAt: "2026-12-01T00:00:00Z",
          includesIdentity: true,
          includesAppData: false,
          bridges: [
            {
              ...bridge,
              id: "b1",
              name: "Living Room",
              exists: false,
              savedDevices: { total: 3, missing },
            },
            {
              ...bridge,
              id: "b2",
              name: "Garage",
              exists: false,
              savedDevices: { total: 1, missing: [] },
            },
            {
              ...bridge,
              id: "b3",
              name: "Attic",
              exists: true,
              savedDevices: { total: 2, missing },
            },
          ],
        }),
      })),
    );
    const { container } = renderWithProviders(<BackupRestore />);
    const input = container.querySelector('input[type="file"]');
    if (!input) throw new Error("no file input");
    fireEvent.change(input, {
      target: { files: [new File(["zip"], "backup.zip")] },
    });

    const dialog = within(await screen.findByRole("dialog"));
    expect(dialog.getByText(/1 of 3 saved devices with a/)).toBeVisible();
    expect(dialog.getByText(/1 of 1 saved device with a/)).toBeVisible();
    expect(dialog.queryByText(/^Garage: /)).toBeNull();
    const warning = /^Living Room: .+ light\.desk, light\.sofa\./;
    for (const option of [
      dialog.getByText("Living Room"),
      dialog.getByLabelText(/^Restore Matter identities/),
    ]) {
      const alert = dialog.getByText(warning);
      expect(alert.closest(".MuiAlert-standardWarning")).not.toBeNull();
      fireEvent.click(option);
      expect(dialog.queryByText(warning)).toBeNull();
      fireEvent.click(option);
    }

    // the restore skips an existing bridge, so it loses nothing
    expect(dialog.queryByText(/^Attic: /)).toBeNull();
    fireEvent.click(dialog.getByLabelText("Overwrite existing bridges"));
    expect(dialog.getByText(/^Attic: /)).toBeVisible();
  });

  it("drops the old warning when the next restore fails", async () => {
    vi.mocked(backupApi.restoreBackupSnapshot)
      .mockResolvedValueOnce({
        bridgesRestored: 1,
        bridgesSkipped: 0,
        mappingsRestored: 0,
        identitiesRestored: 0,
        identitiesSkipped: [
          { bridgeId: "b2", name: "Garage", reason: "missing" },
        ],
        errors: [],
        restartRequired: false,
      })
      .mockRejectedValueOnce(new Error("Backup not found"));
    renderWithProviders(<BackupRestore />);
    const restore = async () => {
      fireEvent.click(await screen.findByLabelText("Restore"));
      const dialog = await screen.findByRole("dialog");
      fireEvent.click(within(dialog).getByRole("button", { name: "Restore" }));
    };
    const warning = /no Matter identity for Garage/;

    await restore();
    expect(await screen.findByText(warning)).toBeInTheDocument();
    await restore();
    expect(await screen.findByText("Backup not found")).toBeInTheDocument();
    expect(screen.queryByText(warning)).toBeNull();
  });

  it("starts the upload dialog with overwrite off every time", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: true,
        json: async () => ({
          version: 2,
          createdAt: "2026-12-01T00:00:00Z",
          includesIdentity: true,
          includesAppData: false,
          bridges: [],
        }),
      })),
    );
    const { container } = renderWithProviders(<BackupRestore />);
    const open = async () => {
      const input = container.querySelector('input[type="file"]');
      if (!input) throw new Error("no file input");
      fireEvent.change(input, {
        target: { files: [new File(["zip"], "backup.zip")] },
      });
      return await screen.findByRole("dialog");
    };

    let dialog = await open();
    const overwrite = () =>
      within(dialog).getByLabelText("Overwrite existing bridges");
    fireEvent.click(overwrite());
    expect(overwrite()).toBeChecked();
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    dialog = await open();
    expect(overwrite()).not.toBeChecked();
  });
});
