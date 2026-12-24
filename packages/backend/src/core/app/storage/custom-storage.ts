import { ClusterId } from "@home-assistant-matter-hub/common";
import type { SupportedStorageTypes } from "@matter/general";
import { FileStorageDriver } from "@matter/nodejs";

export class CustomStorage extends FileStorageDriver {
  static readonly driverId = "hamh";

  override async keys(contexts: string[]): Promise<string[]> {
    const key = this.getContextBaseKey(contexts);
    const clusters: string[] = Object.values(ClusterId);
    if (
      key.startsWith("root.parts.aggregator.parts.") &&
      clusters.some((cluster) => key.endsWith(cluster))
    ) {
      return [];
    }
    // A torn write or older flat-file layout can leave a ".tmp" atomic-write
    // artefact behind (parsed as key "tmp"). Never surface it as a value key.
    return (await super.keys(contexts)).filter((key) => key !== "tmp");
  }

  override async get<T extends SupportedStorageTypes>(
    contexts: string[],
    key: string,
  ): Promise<T | undefined> {
    if (key === "tmp") return undefined;
    return await super.get<T>(contexts, key);
  }
}
