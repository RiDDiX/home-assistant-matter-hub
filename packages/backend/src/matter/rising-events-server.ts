import { Logger, StorageManager } from "@matter/general";
import { EventsBehavior } from "@matter/main/node";
import { OccurrenceManager, VolatileEventStore } from "@matter/main/protocol";

const logger = Logger.get("RisingEventsServer");

/**
 * matter.js continues from the stored event number, and a restored backup brings
 * back an older one. Apple drops every event up to the highest number it ever
 * saw from a node, so buttons, doorbells and locks would stay silent until the
 * numbers have caught up (#610). The clock is always ahead of them, and Matter
 * allows a gap after a restart.
 */
export class RisingEventsServer extends EventsBehavior {
  override async initialize() {
    // a factory reset initializes again and keeps its running store
    if (!this.env.owns(OccurrenceManager)) {
      try {
        const storage = this.env.get(StorageManager).createContext("events");
        const key = VolatileEventStore.LAST_RESERVED_NUMBER_KEY;
        const now = BigInt(Date.now());
        if (!((await storage.get<bigint>(key, 0n)) >= now)) {
          await storage.set(key, now);
        }
      } catch (e) {
        logger.warn("Could not raise the event numbers:", e);
      }
    }
    await super.initialize();
  }
}
