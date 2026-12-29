/** Segment of vacuum/get_segments and of the last_seen_segments option. */
export interface VacuumSegment {
  id: string;
  name: string;
}

const MAP_FIRST = /^([^_]+)_/;

// Integrations whose segment ids name the map. Many robots report the rooms of
// the current map only, so without the map a missing room proves nothing.
const MAP_OF_SEGMENT = new Map([
  ["roborock", MAP_FIRST],
  ["ecovacs", MAP_FIRST],
  ["electrolux", MAP_FIRST],
  ["dreame_vacuum", MAP_FIRST],
  ["roomba_rest980", /:([^:]+)$/],
]);

/** The integration reports enough to tell a removed room from an absent one. */
export function tellsRemovedSegments(platform: string | undefined): boolean {
  return MAP_OF_SEGMENT.has(platform ?? "");
}

/**
 * The mapped segments that are gone from the vacuum for sure. Their map has to
 * be reported as it was when the areas were mapped, short of a few rooms. A new
 * or renamed room may be one that is missing, so that keeps them all.
 */
export function removedSegments(
  platform: string | undefined,
  mapped: readonly string[],
  lastSeen: readonly VacuumSegment[],
  current: readonly VacuumSegment[],
): Set<string> {
  const mapOf = (id: string) =>
    MAP_OF_SEGMENT.get(platform ?? "")?.exec(id)?.[1];
  const names = new Map(lastSeen.map(({ id, name }) => [id, name]));
  const present = new Set(current.map(({ id }) => id));
  const missing = [...new Set([...names.keys(), ...mapped])].filter(
    (id) => !present.has(id),
  );
  const isSure = (map: string | undefined) => {
    if (map === undefined) return false;
    const rooms = current.filter(({ id }) => mapOf(id) === map);
    return (
      rooms.every(({ id, name }) => names.get(id) === name) &&
      rooms.length > missing.filter((id) => mapOf(id) === map).length
    );
  };
  return new Set(mapped.filter((id) => !present.has(id) && isSure(mapOf(id))));
}
