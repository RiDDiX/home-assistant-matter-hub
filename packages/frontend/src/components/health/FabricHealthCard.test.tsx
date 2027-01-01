import { screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import i18n from "../../i18n/index.ts";
import { renderWithProviders } from "../../test/render.tsx";
import { FabricHealthCard } from "./FabricHealthCard.tsx";

const fabrics = [{ fabricIndex: 1, rootVendorId: 4631, label: "" }];
const session = (peerNodeId: string) => ({
  peerNodeId,
  fabricIndex: 1,
  compressedFabricId: "a5304e53616f4273",
  subscriptionCount: 1,
});
const command = (lastCommandMsAgo: number, peerNodeId = "7") => ({
  fabricIndex: 1,
  peerNodeId,
  lastCommandMsAgo,
});
const HINT = /the command never reached HAMH/;

describe("FabricHealthCard last command", () => {
  afterEach(async () => {
    await i18n.changeLanguage("en");
  });

  it.each([
    [5_000, "Last command 5 s ago", "Letzter Befehl vor 5 s"],
    [185_000, "Last command 3 min ago", "Letzter Befehl vor 3 min"],
    [7_200_000, "Last command 2 h ago", "Letzter Befehl vor 2 h"],
    [86_400_000, "Last command 1 day ago", "Letzter Befehl vor 1 Tag"],
    [172_800_000, "Last command 2 days ago", "Letzter Befehl vor 2 Tagen"],
  ])("shows %i ms in a readable unit", async (msAgo, en, de) => {
    const card = (
      <FabricHealthCard
        fabrics={fabrics}
        sessions={[]}
        lastCommands={[command(msAgo), command(msAgo + 999_999_999, "8")]}
      />
    );
    const { unmount } = renderWithProviders(card);
    expect(screen.getByText(en)).toBeVisible();
    expect(screen.queryByText(HINT)).not.toBeInTheDocument();
    unmount();

    await i18n.changeLanguage("de");
    renderWithProviders(card);
    expect(screen.getByText(de)).toBeVisible();
  });

  it("explains a fabric without a command", () => {
    renderWithProviders(
      <FabricHealthCard
        fabrics={fabrics}
        sessions={[session("7")]}
        lastCommands={[{ ...command(5_000), fabricIndex: 2 }]}
      />,
    );

    expect(screen.getByText("No command since HAMH started")).toBeVisible();
    expect(screen.getByText(HINT)).toBeVisible();
  });

  it("drops the hint when the bridge turns a controller of the fabric away", () => {
    renderWithProviders(
      <FabricHealthCard
        fabrics={fabrics}
        sessions={[]}
        ignoredPeers={[
          {
            peerNodeId: "7",
            fabricIndex: 1,
            compressedFabricId: "a5304e53616f4273",
            peerAddress: null,
            lastSeenMsAgo: 5,
          },
        ]}
      />,
    );

    expect(screen.getByText("No command since HAMH started")).toBeVisible();
    expect(screen.queryByText(HINT)).not.toBeInTheDocument();
  });

  it("tells the controllers of a fabric apart", () => {
    renderWithProviders(
      <FabricHealthCard
        fabrics={fabrics}
        sessions={[session("7"), session("8"), session("9")]}
        lastCommands={[command(5_000)]}
        ignoreList={[{ compressedFabricId: "a5304e53616f4273", nodeId: "9" }]}
      />,
    );

    expect(screen.getByText(/^Node 7 /)).toHaveTextContent(
      "Node 7 | Subscriptions: 1 | Last command 5 s ago",
    );
    expect(screen.getByText(/^Node 8 /)).toHaveTextContent(
      "Node 8 | Subscriptions: 1 | No command since HAMH started",
    );
    expect(screen.getByText("Node 9")).toBeVisible();
  });
});
