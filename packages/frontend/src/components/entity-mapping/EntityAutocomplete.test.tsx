import { act, fireEvent, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderWithProviders } from "../../test/render.tsx";
import { EntityAutocomplete } from "./EntityAutocomplete.tsx";

describe("EntityAutocomplete", { timeout: 20_000 }, () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ entities: [] }),
      }),
    );
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("drops the pending search when unmounted", () => {
    const { unmount } = renderWithProviders(
      <EntityAutocomplete value="" onChange={vi.fn()} label="Entity" />,
    );
    expect(fetch).toHaveBeenCalledTimes(1);

    fireEvent.change(screen.getByRole("combobox"), {
      target: { value: "light" },
    });
    unmount();
    vi.advanceTimersByTime(500);

    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("keeps the newer options when an older search answers last", async () => {
    const answers: ((res: unknown) => void)[] = [];
    vi.mocked(fetch).mockImplementation(
      () => new Promise((resolve) => answers.push(resolve as never)),
    );
    const found = (entity_id: string) => ({
      ok: true,
      json: async () => ({ entities: [{ entity_id }] }),
    });
    renderWithProviders(
      <EntityAutocomplete value="" onChange={vi.fn()} label="Entity" />,
    );
    fireEvent.change(screen.getByRole("combobox"), {
      target: { value: "desk" },
    });
    vi.advanceTimersByTime(500);
    await act(async () => answers[1](found("light.desk")));
    await act(async () => answers[0](found("light.attic")));

    expect(screen.getByText("light.desk")).toBeInTheDocument();
    expect(screen.queryByText("light.attic")).not.toBeInTheDocument();
  });
});
