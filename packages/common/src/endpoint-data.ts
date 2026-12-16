export interface EndpointData {
  id: { global: string; local: string };
  type: { name: string; id: string };
  endpoint: number;
  state: object;
  parts: EndpointData[];
  // HA area of the entity behind the endpoint, entity area before device area
  areaName?: string;
  // the entity's name for the UI (#580), the Matter label is nodeLabel
  entityName?: string;
}
