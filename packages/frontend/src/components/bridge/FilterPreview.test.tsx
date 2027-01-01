import { act, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderWithProviders } from "../../test/render.tsx";
import { FilterPreview } from "./FilterPreview.tsx";

const filter = (value: string) => ({
  include: [{ type: "pattern", value }],
  exclude: [],
});

const answer = (total: number) => ({
  ok: true,
  text: async () =>
    JSON.stringify({ total, domains: {}, entities: [], truncated: false }),
});

describe("FilterPreview", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("keeps the newer result when an older request answers last", async () => {
    const pending: Array<(value: unknown) => void> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(() => new Promise((resolve) => pending.push(resolve))),
    );

    const { rerender } = renderWithProviders(
      <FilterPreview filter={filter("light.*")} />,
    );
    act(() => vi.advanceTimersByTime(800));
    rerender(<FilterPreview filter={filter("switch.*")} />);
    act(() => vi.advanceTimersByTime(800));
    expect(pending).toHaveLength(2);

    await act(async () => pending[1](answer(2)));
    await act(async () => pending[0](answer(1)));

    expect(screen.getByText("2 entities match")).toBeInTheDocument();
    expect(screen.queryByText("1 entity matches")).not.toBeInTheDocument();
  });

  it("drops the answer for a filter that was changed meanwhile", async () => {
    const pending: Array<(value: unknown) => void> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(() => new Promise((resolve) => pending.push(resolve))),
    );
    const { rerender } = renderWithProviders(
      <FilterPreview filter={filter("light.*")} />,
    );
    act(() => vi.advanceTimersByTime(800));
    rerender(<FilterPreview filter={filter("switch.*")} />);
    await act(async () => pending[0](answer(1)));
    expect(screen.queryByText("1 entity matches")).not.toBeInTheDocument();

    // back to the first filter before the second one was asked for
    rerender(<FilterPreview filter={filter("light.*")} />);
    act(() => vi.advanceTimersByTime(800));
    await act(async () => pending[1](answer(1)));
    expect(screen.getByText("1 entity matches")).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Preview Matching Entities" }),
    ).toBeEnabled();
  });

  it("names the device limit of server mode", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => answer(11)),
    );
    const { rerender } = renderWithProviders(
      <FilterPreview filter={filter("light.*")} />,
    );
    await act(() => vi.advanceTimersByTimeAsync(800));
    expect(screen.getByText("11 entities match")).toBeInTheDocument();
    expect(screen.queryByText(/at most 10 devices/)).not.toBeInTheDocument();

    rerender(<FilterPreview filter={filter("light.*")} serverMode />);
    expect(screen.getByText(/at most 10 devices/)).toBeInTheDocument();
  });

  // #580: the rows name entities like the cards and keep the entity_id
  it("shows name, device and area of a matching entity", async () => {
    const fetch = vi.fn(async (_url: string, _init: RequestInit) => ({
      ok: true,
      text: async () =>
        JSON.stringify({
          total: 1,
          domains: { sensor: 1 },
          entities: [
            {
              entity_id: "sensor.desk_temp",
              friendly_name: "Desk Hub Temperature",
              domain: "sensor",
              name: "Temperature",
              deviceName: "Desk Hub",
              areaName: "Office",
            },
          ],
          truncated: false,
        }),
    }));
    vi.stubGlobal("fetch", fetch);

    renderWithProviders(
      <FilterPreview
        filter={filter("sensor.*")}
        bridgeId="b1"
        preferEntityAlias
      />,
    );
    await act(async () => vi.advanceTimersByTime(800));

    expect(screen.getByText("Temperature")).toBeInTheDocument();
    expect(screen.getByText("sensor.desk_temp (Sensor)")).toBeInTheDocument();
    expect(screen.getByText("Desk Hub · Office")).toBeInTheDocument();
    expect(JSON.parse(String(fetch.mock.calls[0][1].body))).toMatchObject({
      bridgeId: "b1",
      preferEntityAlias: true,
    });
  });

  it("suggests server mode for a vacuum only while it is off", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: true,
        text: async () =>
          JSON.stringify({
            total: 1,
            domains: { vacuum: 1 },
            entities: [],
            truncated: false,
          }),
      })),
    );
    const { rerender } = renderWithProviders(
      <FilterPreview filter={filter("vacuum.*")} />,
    );
    await act(async () => vi.advanceTimersByTime(800));
    expect(screen.getByText(/Consider using Server Mode/)).toBeInTheDocument();

    rerender(<FilterPreview filter={filter("vacuum.*")} serverMode />);
    expect(
      screen.queryByText(/Consider using Server Mode/),
    ).not.toBeInTheDocument();
  });
});
