import { fireEvent, screen } from "@testing-library/react";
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
});
