import flowChart from "../../flows/flow.json";
import flowOptions from "../../flows/flow.options.json";
import samples from "../../flows/extensions/samples.json";
import { ACTIONS } from "../core/actions";
import type { Chart, FlowOptions } from "../core/chart";
import { type Extension, extend } from "../core/extend";
import { type FeatureName, type FeaturesDoc, NEEDS, prune, resolve, type SamplesOptions } from "../core/features";
import { GUARDS } from "../core/guards";
import type { Capability } from "../ports/tracker";

/** The one statechart: every part beyond the base is tagged with the switch that keeps it (docs/flows.md). */
export const FLOW = { chart: flowChart as unknown as Chart, options: flowOptions as unknown as FlowOptions };

/** Extensions shipped with Flowee, named `builtin:<name>` in a document (flows/extensions/). */
export const BUILTIN: Record<string, Extension> = { samples: samples as unknown as Extension };

/** An extension in a workspace document: inline, or a shipped one by name, alone or with its options. */
export type ExtensionRef = Extension | `builtin:${string}` | { name: `builtin:${string}`; options?: Partial<SamplesOptions> };

/** The shipped extension an entry names, without `builtin:`, and its options; undefined for an inline extension. */
export function shipped(e: ExtensionRef): { name: string; options?: Partial<SamplesOptions> } | undefined {
  if (typeof e === "string") return { name: e.replace(/^builtin:/, "") };
  if (typeof e?.name !== "string" || !e.name.startsWith("builtin:")) return undefined;
  return { name: e.name.slice(8), options: (e as { options?: Partial<SamplesOptions> }).options };
}

/**
 * Named starting points. Both load the one chart; `start` is the switches a new document starts with (the wizard,
 * the configure skill). A document's own `features` are always its switches, so a document written before keeps
 * its meaning: a preset name never switches anything on by itself.
 */
export const PRESETS: Record<string, { chart: Chart; options: FlowOptions; start: FeaturesDoc }> = {
  trunk: { ...FLOW, start: { dependencyTickets: true } },
  "pr-release": { ...FLOW, start: { pullRequests: true, releases: true, dependencyTickets: true } },
};

/** A starting point's switches a tracker with these capabilities can do; the others are simply not applied. */
export const startOf = (preset: string, caps: readonly Capability[]): FeaturesDoc =>
  Object.fromEntries(Object.entries(PRESETS[preset].start).filter(([k]) => (NEEDS[k as FeatureName] ?? []).every((c) => caps.includes(c))));

type FlowDoc = { flow: { preset: string } | { chart: Chart; options: FlowOptions }; features?: FeaturesDoc; extensions?: ExtensionRef[] };

/**
 * The extensions a document names, shipped ones resolved, with the compatibility mapping: the former
 * `features.samples` is `builtin:samples` with its `root` and `notNeededLabel` (docs/flows.md, "Extending the flow").
 */
export function extensionsOf(d: FlowDoc): Extension[] {
  // an unknown shipped name is the validator's to report; it adds nothing
  const out = (d.extensions ?? []).flatMap((e) => {
    const s = shipped(e);
    if (!s) return [e as Extension];
    return s.name === "samples" && s.options ? samplesWith(s.options) : (BUILTIN[s.name] ?? []);
  });
  const s = d.features?.samples;
  // an inline chart reads `samples` as a switch of its own tags; a preset gets the extension
  if (s && "preset" in d.flow && !out.some((e) => e.name === "samples")) out.push(samplesWith(s === true ? {} : s));
  return out;
}

/** The shipped samples extension with the options of the former switch in its pathsExist guards. */
export function samplesWith(o: Partial<SamplesOptions>): Extension {
  const json = JSON.stringify(BUILTIN.samples, (k, v) => {
    if (v && typeof v === "object" && (v as { type?: string }).type === "pathsExist")
      return { ...v, params: { ...v.params, ...(o.root !== undefined ? { root: o.root } : {}), ...(o.notNeededLabel !== undefined ? { unlessLabel: o.notNeededLabel } : {}) } };
    return v;
  });
  return JSON.parse(json) as Extension;
}

/** The workspace's flow as written: a preset or its inline chart, with its extensions merged, before pruning. */
export function rawFlow(d: FlowDoc): { chart: Chart; options: FlowOptions; problems: string[] } {
  const f = "preset" in d.flow ? PRESETS[d.flow.preset] : d.flow;
  const exts = extensionsOf(d);
  if (!exts.length) return { chart: f.chart, options: f.options, problems: [] };
  const { chart, options, problems } = extend(f.chart, f.options, exts, Object.keys(GUARDS), Object.keys(ACTIONS));
  return { chart, options, problems };
}

/** The workspace's flow: the merged chart with the states, transitions, roles and commands of switched-off features removed. */
export const flowOf = (d: FlowDoc) => {
  const f = rawFlow(d);
  return prune(f.chart, f.options, resolve(d.features));
};
