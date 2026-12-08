// Feature switches of a flow. A preset tags the states, transitions, roles and commands that belong to a feature
// (`meta.features` / `features`: terms that must all hold); loading a workspace prunes what its switched-off
// features tag, so one statechart file (openable in Stately) serves every combination.
import type { Capability } from "../ports/tracker";
import type { Chart, FlowOptions, StateNode, Transition } from "./chart";
import { BUILTIN, list } from "./chart";

export interface PullRequestsFeature {
  /** The ticket's branch; `{n}` is the ticket number. */
  branch: string;
  /** Check names that must be green; empty: every check of the head. */
  checks: string[];
  method: "merge" | "squash" | "rebase";
  /** `flow`: the tester's pass merges; `developer`: the developer merges before the hand-off. */
  merger: "flow" | "developer";
  deleteBranch: boolean;
}

export interface ReleasesFeature {
  /** `release`: the latest published release; `tag`: the commit `tag` points at. */
  source: "release" | "tag";
  tag?: string;
  /** A tag moved forward over main as far as no commit belongs to an untested ticket. */
  testedTag?: string;
  /** Checks a commit needs green before `testedTag` moves onto it. */
  checks: string[];
  /** Commit types never tagged (CI skips their builds). */
  skip: string[];
  /** Test cards wait in `awaiting release` until the release has the ticket's code. */
  hold: boolean;
  /** Test cards say `📦 In <version> or later`. */
  versionLine: boolean;
  /** A non-draft prerelease counts as a published release (`source: "release"`). */
  prerelease: boolean;
  /** Only releases with one of these tags count (`source: "release"`); empty: every release. */
  tags: string[];
}

/** The former `features.samples`: now the `samples` example extension (docs/flows.md, "Extending the flow"). */
export interface SamplesOptions {
  /** Sample paths must start with this. */
  root: string;
  /** Tickets with this label need no sample. */
  notNeededLabel: string;
}

export interface UiReviewFeature {
  /** Globs: a change under one of them is a UI change. */
  paths: string[];
  /** Globs: an added file under one of them is a UI change. */
  addedFiles: string[];
  /** Regular expressions: an added line matching one is a UI change; an object only in files under its `paths`. */
  addedLines: (string | { pattern: string; paths: string[] })[];
  /** Globs never counted. */
  ignore: string[];
}

export interface DependencyTicketsFeature {
  /** Pull request authors whose open pull requests become tickets. */
  authors: string[];
  /** Labels the filed ticket gets besides the initial state's. */
  labels: string[];
  /** Repositories outside the workspace whose dependency pull requests become tickets in its first repository. */
  repos: string[];
}

export interface SecurityAlertTicketsFeature {
  /** Labels the filed ticket gets besides the initial state's. */
  labels: string[];
  /** Hours between two checks of every open alert (the fallback for missed deliveries). */
  checkHours: number;
}

export interface UserFeedbackFeature {
  /** The label that marks user feedback (untrusted text from outside the team). */
  label: string;
  /** The role that triages it (in any state, until it is checked). */
  role: string;
  /** true: the board triages it automatically; false: a new ticket with the label waits for a human first. */
  autoTriage: boolean;
}

/** Resolved switches: a feature is on when present. */
export interface Features {
  pullRequests?: PullRequestsFeature;
  releases?: ReleasesFeature;
  uiReview?: UiReviewFeature;
  dependencyTickets?: DependencyTicketsFeature;
  securityAlertTickets?: SecurityAlertTicketsFeature;
  userFeedback?: UserFeedbackFeature;
  /** The former samples switch, kept for an inline chart's own `samples` tags; a preset gets the extension instead. */
  samples?: SamplesOptions;
}

export type FeatureName = Exclude<keyof Features, "samples">;

/** As written in a workspace document: false/absent off, true on with defaults, an object on with options. */
export type FeaturesDoc = { [K in FeatureName]?: boolean | Partial<NonNullable<Features[K]>> } & {
  /** The former name of `userFeedback` (automatic triage); still read when `userFeedback` is absent. */
  untrustedReports?: boolean | Partial<Omit<UserFeedbackFeature, "autoTriage">>;
  /** The former samples switch: the workspace gets the `builtin:samples` extension with these options. */
  samples?: boolean | Partial<SamplesOptions>;
};

export const DEFAULTS: { [K in FeatureName]-?: NonNullable<Features[K]> } = {
  pullRequests: { branch: "flowee/{n}", checks: [], method: "merge", merger: "flow", deleteBranch: true },
  releases: { source: "release", checks: [], skip: ["docs", "chore", "test"], hold: true, versionLine: true, prerelease: false, tags: [] },
  uiReview: { paths: [], addedFiles: [], addedLines: [], ignore: [] },
  dependencyTickets: { authors: ["dependabot[bot]", "renovate[bot]"], labels: [], repos: [] },
  securityAlertTickets: { labels: ["bug"], checkHours: 6 },
  userFeedback: { label: "feedback", role: "board", autoTriage: true },
};

export const FEATURES = Object.keys(DEFAULTS) as FeatureName[];

/** The tracker capabilities each feature uses. */
export const NEEDS: Record<FeatureName, Capability[]> = {
  pullRequests: ["branches", "pulls", "checks"],
  releases: ["releases", "tags"],
  uiReview: ["branches"],
  dependencyTickets: ["pulls"],
  // a mixed workspace files the alerts of the repositories whose tracker has them (config/features.ts)
  securityAlertTickets: [],
  userFeedback: [],
};

/** Features without a part in the chart (scheduled and webhook work only): every flow has them. */
export const UNTAGGED: FeatureName[] = ["securityAlertTickets"];

export function resolve(doc: FeaturesDoc = {}): Features {
  const out: Record<string, unknown> = {};
  // the former `untrustedReports` is `userFeedback` with automatic triage
  if (doc.samples) out.samples = { root: "", notNeededLabel: "not file related", ...(doc.samples === true ? {} : doc.samples) };
  if (doc.untrustedReports && doc.userFeedback === undefined) doc = { ...doc, userFeedback: { ...(doc.untrustedReports === true ? {} : doc.untrustedReports), autoTriage: true } };
  for (const k of FEATURES) {
    const v = doc[k];
    if (v) out[k] = { ...DEFAULTS[k], ...(v === true ? {} : v) };
  }
  return out as Features;
}

/** A term: `uiReview` (on), `!uiReview` (off), `pullRequests.merger=flow` (on with that option), `releases.hold` (on, option true). */
export function holds(term: string, f: Features): boolean {
  if (term.startsWith("!")) return !holds(term.slice(1), f);
  const [path, want] = term.split("=");
  const [name, key] = path.split(".");
  const on = f[name as FeatureName] as Record<string, unknown> | undefined;
  if (!on) return false;
  if (!key) return true;
  return want === undefined ? !!on[key] : String(on[key]) === want;
}

const all = (terms: unknown, f: Features) => list(terms as string | string[] | undefined).every((t) => holds(t, f));
const metaOf = (x: { meta?: unknown }) => (x.meta ?? {}) as { features?: string | string[] };

/** Feature names a chart and its options tag, and those without a part in the chart. */
export function featuresOf(chart: Chart, options: FlowOptions): Set<string> {
  const out = new Set<string>();
  const add = (terms: unknown) => list(terms as string | string[] | undefined).forEach((t) => out.add(t.replace(/^!/, "").split(/[.=]/)[0]));
  for (const s of Object.values(chart.states ?? {})) {
    add(metaOf(s).features);
    for (const raw of Object.values(s.on ?? {})) for (const t of list(raw)) if (typeof t !== "string") add(metaOf(t).features);
  }
  for (const x of [...Object.values(options.roles ?? {}), ...Object.values(options.commands ?? {}), ...(options.ticks ?? [])]) add((x as { features?: unknown }).features);
  for (const k of UNTAGGED) out.add(k);
  return out;
}

/** The chart and options with everything a switched-off feature tags removed. */
export function prune(chart: Chart, options: FlowOptions, f: Features): { chart: Chart; options: FlowOptions } {
  const states: Record<string, StateNode> = {};
  const events = new Set<string>();
  for (const [name, s] of Object.entries(chart.states ?? {})) {
    if (!all(metaOf(s).features, f)) continue;
    const on: Record<string, Transition[]> = {};
    for (const [ev, raw] of Object.entries(s.on ?? {})) {
      const ts = list(raw)
        .map((t) => (typeof t === "string" ? { target: t } : t))
        .filter((t) => all(metaOf(t).features, f));
      if (ts.length) {
        on[ev] = ts;
        events.add(ev);
      }
    }
    states[name] = { ...s, on };
  }
  const roles = Object.fromEntries(Object.entries(options.roles ?? {}).filter(([, r]) => all(r.features, f)));
  const keep = (rs: string[]) => rs.filter((r) => r in roles);
  const commands = Object.fromEntries(
    Object.entries(options.commands ?? {})
      .filter(([c, o]) => all(o.features, f) && (o.read || (BUILTIN as readonly string[]).includes(c) || events.has(c)))
      .map(([c, o]) => [c, { ...o, roles: keep(o.roles ?? []) }]),
  );
  return {
    chart: { ...chart, states },
    options: {
      ...options,
      roles,
      commands,
      inboxRoles: keep(options.inboxRoles ?? []),
      ticks: (options.ticks ?? []).filter((t) => all(t.features, f) && events.has(t.event)),
    },
  };
}

/** `*` any characters but `/`, `**` any path (also empty), `?` one character. */
export function glob(pattern: string): RegExp {
  let re = "";
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === "*" && pattern[i + 1] === "*") {
      re += pattern[i + 2] === "/" ? "(?:.*/)?" : ".*";
      i += pattern[i + 2] === "/" ? 2 : 1;
    } else if (ch === "*") re += "[^/]*";
    else if (ch === "?") re += "[^/]";
    else re += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}
