import { isDeepEqual, Logger } from "@matter/general";
import type { Endpoint } from "@matter/main";
import { Node } from "@matter/main/node";
import { hasRemoteActor } from "@matter/main/protocol";
import type { AttributeId, ClusterId } from "@matter/main/types";

const logger = Logger.get("RepeatedRemoteWrite");

// Watched attribute ids per cluster protocol; an entry means it is wrapped.
const watched = new WeakMap<object, Set<number>>();
// Repeated values per interaction, keyed endpoint/cluster/attribute.
const repeated = new WeakMap<object, Map<string, unknown>>();
// Clusters per endpoint already warned about.
const missingLogged = new WeakMap<Endpoint, Set<ClusterId>>();

// Each chunk of a write gets its own context and interactionEnd may carry the
// first one, but all of them share the exchange.
export const interactionOf = (session: object) =>
  (session as { exchange?: object }).exchange ?? session;

function logMissing(
  endpoint: Endpoint,
  clusterId: ClusterId,
  ...values: unknown[]
) {
  const logged = missingLogged.get(endpoint) ?? new Set();
  missingLogged.set(endpoint, logged);
  if (!logged.has(clusterId)) {
    logged.add(clusterId);
    logger.warn(...values);
  }
}

// matter.js drops a remote write that repeats the current value before any
// $Changing or $Changed event. Only remote writes open the cluster protocol
// for writing, so a wrapper there still sees them. The returned function
// hands out the repeated value of an interaction once.
export function trackRepeatedRemoteWrite(
  endpoint: Endpoint,
  clusterId: ClusterId,
  attributeId: AttributeId,
): (session?: object) => unknown {
  const key = () => `${endpoint.number}/${clusterId}/${attributeId}`;

  const install = () => {
    try {
      const cluster =
        Node.forEndpoint(endpoint).protocol?.[endpoint.number]?.[clusterId];
      if (typeof cluster?.openForWrite !== "function") {
        logMissing(
          endpoint,
          clusterId,
          `No cluster protocol for ${key()}, repeats stay unseen`,
        );
        return;
      }
      let ids = watched.get(cluster);
      if (ids) {
        ids.add(attributeId);
        return;
      }
      ids = new Set([attributeId]);
      watched.set(cluster, ids);
      const prefix = `${endpoint.number}/${clusterId}/`;
      const open = cluster.openForWrite.bind(cluster);
      cluster.openForWrite = async (session) => {
        const state = await open(session);
        return new Proxy(state, {
          set: (target, property, value) => {
            let same: boolean | undefined;
            try {
              if (
                typeof property === "string" &&
                ids.has(Number(property)) &&
                hasRemoteActor(session)
              ) {
                same = isDeepEqual(Reflect.get(target, property), value);
              }
            } catch (error) {
              logger.debug(`Repeat check failed on ${prefix}`, error);
            }
            // Throws when the write is refused, so only accepted repeats count.
            const written = Reflect.set(target, property, value);
            if (same !== undefined) {
              const id = prefix + String(property);
              const interaction = interactionOf(session);
              let values = repeated.get(interaction);
              if (written && same) {
                if (!values) {
                  values = new Map();
                  repeated.set(interaction, values);
                }
                values.set(id, value);
              } else {
                values?.delete(id);
              }
            }
            return written;
          },
        });
      };
    } catch (error) {
      logMissing(
        endpoint,
        clusterId,
        `Cannot watch repeated writes on ${endpoint}:`,
        error,
      );
    }
  };

  // The cluster protocol entry is added after the behavior initialized; the
  // endpoint turns ready only once every behavior did.
  if (endpoint.lifecycle.isReady) {
    install();
  } else {
    endpoint.lifecycle.ready.once(install);
  }

  return (session) => {
    const values = session ? repeated.get(interactionOf(session)) : undefined;
    if (!values?.has(key())) {
      return undefined;
    }
    const value = values.get(key());
    values.delete(key());
    return value;
  };
}
