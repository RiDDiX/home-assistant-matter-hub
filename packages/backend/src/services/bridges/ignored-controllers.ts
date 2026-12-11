import {
  type IgnoredController,
  ignoredControllerKey,
  normalizeCompressedFabricId,
  normalizeMatterId,
} from "@home-assistant-matter-hub/common";
import { Logger } from "@matter/general";

type Listener = () => void;

const logger = Logger.get("IgnoredControllers");

// The controllers every bridge turns away (#565). One list for the whole app,
// one fabric usually spans all bridges. The start handler loads it from the
// settings, the settings API changes it, and each SessionSupervisor checks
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
      list.map((c) => [
        ignoredControllerKey(c.compressedFabricId, c.nodeId),
        c,
      ]),
    );
    for (const listener of this.listeners) {
      // one bridge must not keep the others from applying the list
      try {
        listener();
      } catch (e) {
        logger.warn("Applying the ignored controllers failed:", e);
      }
    }
  }

  // The fabric's compressed id and the node id as matter.js holds them
  // (bigint), or as strings.
  find(
    compressedFabricId: unknown,
    nodeId: unknown,
  ): IgnoredController | undefined {
    if (this.byKey.size === 0) return undefined;
    const fabric = normalizeCompressedFabricId(compressedFabricId);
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

// After a bridge was paired into a fabric, the controllers of that fabric
// keep their sessions for a while even when ignored, so the commissioner can
// read the bridge structure (#565). Kept per bridge id outside the
// SessionSupervisor, so a bridge restart in the middle of that read keeps it,
// and per fabric, so pairing another fabric does not cut a grace short.
class PairingGraces {
  // bridge id -> compressed fabric id -> end of the grace
  private readonly graces = new Map<string, Map<string, number>>();

  start(bridgeId: string, compressedFabricId: string, until: number): void {
    let fabrics = this.graces.get(bridgeId);
    if (fabrics === undefined) {
      fabrics = new Map();
      this.graces.set(bridgeId, fabrics);
    }
    fabrics.set(compressedFabricId, until);
  }

  // whether the controllers of this fabric are still let through
  covers(bridgeId: string, compressedFabricId: string): boolean {
    const until = this.prune(bridgeId)?.get(compressedFabricId);
    return until !== undefined;
  }

  // ms until the next grace of this bridge ends, 0 when none runs
  nextEndMs(bridgeId: string): number {
    const fabrics = this.prune(bridgeId);
    if (fabrics === undefined) return 0;
    return Math.min(...fabrics.values()) - Date.now();
  }

  // a deleted bridge, a restart keeps its graces
  forget(bridgeId: string): void {
    this.graces.delete(bridgeId);
  }

  clear(): void {
    this.graces.clear();
  }

  private prune(bridgeId: string) {
    const fabrics = this.graces.get(bridgeId);
    if (fabrics === undefined) return undefined;
    const now = Date.now();
    for (const [fabric, until] of fabrics) {
      if (now >= until) fabrics.delete(fabric);
    }
    if (fabrics.size === 0) {
      this.graces.delete(bridgeId);
      return undefined;
    }
    return fabrics;
  }
}

export const pairingGraces = new PairingGraces();
