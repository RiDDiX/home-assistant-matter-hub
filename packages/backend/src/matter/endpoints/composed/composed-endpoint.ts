import type { HomeAssistantEntityState } from "@home-assistant-matter-hub/common";
import { Endpoint, type EndpointType } from "@matter/main";
import debounce from "debounce";
import type { HomeAssistantStates } from "../../../services/home-assistant/home-assistant-registry.js";
import { mappedNonSubStateChanged } from "../entity-endpoint.js";
import {
  stateOrRemoved,
  updateEntityState,
  warnOnFailedUpdate,
} from "../update-entity-state.js";

/** Feeds Home Assistant states to a composed parent and its sub-endpoints. */
export abstract class ComposedEndpoint extends Endpoint {
  readonly entityId: string;
  readonly mappedEntityIds: string[];
  protected subEndpoints = new Map<string, Endpoint>();
  // Keyed per endpoint: the parent and a sub-endpoint can share one entityId
  // and must not be de-duped against each other.
  private lastStates = new Map<Endpoint, string>();
  private lastMappedStates = new Map<string, string>();
  private debouncedUpdates = new Map<
    Endpoint,
    ReturnType<
      typeof debounce<(ep: Endpoint, s: HomeAssistantEntityState) => void>
    >
  >();

  protected constructor(
    type: EndpointType,
    entityId: string,
    id: string,
    parts: Endpoint[],
    mappedEntityIds: string[],
  ) {
    super(type, { id, parts });
    this.entityId = entityId;
    this.mappedEntityIds = mappedEntityIds;
  }

  abstract updateStates(states: HomeAssistantStates): Promise<void>;

  /** What an endpoint gets for the state Home Assistant reports. */
  protected effectiveState(
    _entityId: string,
    state: HomeAssistantEntityState,
  ): HomeAssistantEntityState {
    return state;
  }

  protected mappedStateChanged(states: HomeAssistantStates): boolean {
    return mappedNonSubStateChanged(
      this.mappedEntityIds,
      this.subEndpoints,
      states,
      this.lastMappedStates,
    );
  }

  protected scheduleUpdate(
    endpoint: Endpoint,
    entityId: string,
    states: HomeAssistantStates,
    force = false,
  ) {
    const reported = stateOrRemoved(
      states,
      entityId,
      this.lastStates.has(endpoint),
    );
    if (!reported) return;
    const state = this.effectiveState(entityId, reported);

    const stateJson = JSON.stringify({
      s: state.state,
      a: state.attributes,
    });
    if (!force && this.lastStates.get(endpoint) === stateJson) return;
    this.lastStates.set(endpoint, stateJson);

    // The primary state is unchanged when only a mapped entity moved, so bump
    // last_updated to force the entity$Changed its clusters react to.
    const effectiveState = force
      ? { ...state, last_updated: new Date().toISOString() }
      : state;

    let debouncedFn = this.debouncedUpdates.get(endpoint);
    if (!debouncedFn) {
      debouncedFn = debounce(
        (ep: Endpoint, s: HomeAssistantEntityState) => this.flushUpdate(ep, s),
        50,
      );
      this.debouncedUpdates.set(endpoint, debouncedFn);
    }
    debouncedFn(endpoint, effectiveState);
  }

  private flushUpdate(endpoint: Endpoint, state: HomeAssistantEntityState) {
    return warnOnFailedUpdate(
      state.entity_id,
      updateEntityState(endpoint, state),
    );
  }

  // a rebuild goes through close(), the queued flush must not outlive it (#461)
  override async close() {
    this.clearPendingUpdates();
    await super.close();
  }

  override async delete() {
    this.clearPendingUpdates();
    await super.delete();
  }

  private clearPendingUpdates() {
    for (const fn of this.debouncedUpdates.values()) {
      fn.clear();
    }
  }
}
