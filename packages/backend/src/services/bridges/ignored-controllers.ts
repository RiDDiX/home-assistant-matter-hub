import {
  type IgnoredController,
  ignoredControllerKey,
  normalizeMatterId,
} from "@home-assistant-matter-hub/common";

type Listener = () => void;

// The controllers every bridge turns away (#565). One list for the whole app,
// one fabric usually spans all bridges. The start handler loads it from the
// settings, the settings API replaces it, and each SessionSupervisor checks
// its controller sessions against it.
class IgnoredControllerList {
  private entries: IgnoredController[] = [];
  private byKey = new Map<string, IgnoredController>();
  private readonly listeners = new Set<Listener>();

  get list(): IgnoredController[] {
    return [...this.entries];
  }

  set(list: readonly IgnoredController[]): void {
    this.entries = [...list];
    this.byKey = new Map(
      list.map((c) => [ignoredControllerKey(c.fabricId, c.nodeId), c]),
    );
    for (const listener of this.listeners) {
      try {
        listener();
      } catch {
        // one bridge must not keep the others from applying the list
      }
    }
  }

  // fabricId and nodeId as matter.js holds them (bigint) or as strings
  find(fabricId: unknown, nodeId: unknown): IgnoredController | undefined {
    if (this.byKey.size === 0) return undefined;
    const fabric = normalizeMatterId(fabricId);
    const node = normalizeMatterId(nodeId);
    if (fabric === undefined || node === undefined) return undefined;
    return this.byKey.get(ignoredControllerKey(fabric, node));
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
}

export const ignoredControllers = new IgnoredControllerList();
