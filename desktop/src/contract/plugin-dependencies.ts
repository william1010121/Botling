export interface DepNode {
  name: string;
  title: string;
  version: string;
  enabled: boolean;
  builtIn: boolean;
  failure: string | null;
  app: boolean;
  declared: boolean;
  provides: { services: string[]; slots: string[] };
  requires: string[];
  uses: string[];
  /** The slots it fills now (new names, sorted): what its contributions and `provides.slots` name, while it is on. */
  fills: string[];
  /** The parts of the app it calls, sorted (app-features.ts). A layer apart from `uses`: these are not kernel services. */
  features: string[];
}

/** An arrow from the plugin that needs a service to a plugin that provides it. `live`: both ends are on. */
export interface DepEdge { from: string; to: string; service: string; kind: "requires" | "uses"; live: boolean }
/** A service an enabled plugin requires and no enabled plugin provides; `offProviders` are the plugins that would, but are off. */
export interface DepMissing { plugin: string; service: string; offProviders: string[] }
export type SlotGroup = "view" | "menu" | "status" | "hook" | "other";
export interface DepSlot { slot: string; group: SlotGroup; fills: string[] }
/** One part of the app that some plugin calls, and the plugins that do. */
export interface DepFeature { id: string; member: string; plugins: string[] }
/** An area of the app (the chat's input box, the usage view, ...) with the calls of it that plugins make; areas nobody uses are left out. */
export interface DepFeatureArea { id: string; side: "host" | "web"; title: string; features: DepFeature[]; plugins: string[] }
export interface DepBoard { plugins: DepNode[]; edges: DepEdge[]; missing: DepMissing[]; slots: DepSlot[]; featureAreas: DepFeatureArea[] }
