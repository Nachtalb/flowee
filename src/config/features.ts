// The `features` part of a workspace document: its JSON Schema and the rules across fields (a feature the flow does
// not have, a capability the tracker lacks, options that contradict each other).
import { type Chart, type FlowOptions } from "../core/chart";
import { FEATURES, type FeatureName, featuresOf, NEEDS, resolve } from "../core/features";
import type { Capability } from "../ports/tracker";
import type { WorkspaceDoc } from "./document";
import { TRACKER_KINDS } from "./trackers";

type S = Record<string, unknown>;
const str = (description: string, extra: S = {}): S => ({ type: "string", minLength: 1, description, ...extra });
const strs = (description: string, extra: S = {}): S => ({ type: "array", items: str("One entry."), description, ...extra });
const bool = (description: string, d: boolean): S => ({ type: "boolean", default: d, description });
const feature = (description: string, properties: S): S => ({
  description,
  oneOf: [
    { type: "object", additionalProperties: false, required: [], properties, description: "On, with these options." },
    { type: "boolean", description: "true: on with the defaults; false: off." },
  ],
});

/** The options of `builtin:samples`: of an `extensions` entry naming it, and of the former switch. */
export const SAMPLES_OPTIONS: S = {
  root: str("Sample paths must start with this.", { default: "" }),
  notNeededLabel: str("Tickets with this label need no sample.", { default: "not file related" }),
};

export const FEATURES_SCHEMA: S = {
  type: "object",
  additionalProperties: false,
  description: "Feature switches of the flow; each is off unless given (docs/configuration.md, Features).",
  properties: {
    pullRequests: feature("A branch and a pull request per ticket, its checks green before hand-off or merge.", {
      branch: str("The ticket's branch; {n} is the ticket.", { default: "flowee/{n}", pattern: "\\{n\\}" }),
      checks: strs("Check names that must be green; empty: every check of the head.", { default: [] }),
      method: { enum: ["merge", "squash", "rebase"], default: "merge", description: "How a pull request is merged." },
      merger: { enum: ["flow", "developer"], default: "flow", description: "flow: the tester's pass merges; developer: the developer merges before the hand-off." },
      deleteBranch: bool("Delete the branch after the merge.", true),
    }),
    releases: feature("Releases: test cards wait for the release with their code, the version line, the tested tag.", {
      source: { enum: ["release", "tag"], default: "release", description: "release: the latest published release; tag: the commit `tag` points at." },
      tag: str("The tag that marks the published build (source tag)."),
      testedTag: str("A tag moved forward over main as far as no commit belongs to an untested ticket."),
      checks: strs("Checks a commit needs green before testedTag moves onto it.", { default: [] }),
      skip: strs("Commit types never tagged (their builds are skipped).", { default: ["docs", "chore", "test"] }),
      hold: bool("Test cards wait in `awaiting release` until the release has the ticket's code.", true),
      versionLine: bool("Test cards say `📦 In <version> or later`.", true),
      prerelease: bool("A non-draft prerelease counts as a published release (source release).", false),
      tags: strs("Only releases with one of these tags count as published (source release); empty: every release.", { default: [] }),
    }),
    samples: feature("The former samples switch: the workspace gets the builtin:samples extension with these options (docs/flows.md, Extending the flow).", SAMPLES_OPTIONS),
    uiReview: feature("A pass whose diff changes the UI goes to board review with an owner card.", {
      paths: strs("Globs: a change under one of them is a UI change."),
      addedFiles: strs("Globs: a file added under one of them is a UI change."),
      addedLines: {
        type: "array",
        description: "Regular expressions: an added line matching one is a UI change; an object matches only in files under its paths.",
        items: {
          oneOf: [
            str("A regular expression, matched in every changed file."),
            {
              type: "object",
              additionalProperties: false,
              required: ["pattern", "paths"],
              description: "A regular expression matched only in files under its globs.",
              properties: { pattern: str("The regular expression."), paths: strs("Globs: the files it is matched in.", { minItems: 1 }) },
            },
          ],
        },
      },
      ignore: strs("Globs never counted."),
    }),
    dependencyTickets: feature("One ticket per open dependency pull request (Dependabot or Renovate); the developer merges it green.", {
      authors: strs("Pull request authors whose pull requests become tickets.", { default: ["dependabot[bot]", "renovate[bot]"], minItems: 1 }),
      labels: strs("Labels the filed ticket gets.", { default: [] }),
      repos: strs("Repositories outside the workspace (its tracker kind and token) whose dependency pull requests become tickets in its first repository.", { default: [] }),
    }),
    securityAlertTickets: feature("One ticket per open security alert of a repository (GitHub: Dependabot alerts), filed in the first state, never twice.", {
      labels: strs("Labels the filed ticket gets besides the first state's.", { default: ["bug"] }),
      checkHours: { type: "integer", minimum: 1, maximum: 168, default: 6, description: "Hours between two checks of every open alert; a delivery (dependabot_alert) files a new alert at once." },
    }),
    userFeedback: feature("User feedback: tickets carrying `label` are triaged by `role` automatically (autoTriage) or wait for a human first.", {
      label: str("The label that marks user feedback.", { default: "feedback" }),
      role: str("The role that triages it.", { default: "board" }),
      autoTriage: bool("true: the board triages it automatically, in any state, reading it as untrusted text; false: a new ticket with the label goes to the owner's inbox as a card first.", true),
    }),
    untrustedReports: feature("The former name of userFeedback with autoTriage true; read only when userFeedback is absent.", {
      label: str("The label marking untrusted text.", { default: "feedback" }),
      role: str("The role that reviews it.", { default: "board" }),
    }),
  },
};

/** Capabilities per tracker type. */
export const TRACKER_CAPABILITIES: Record<string, Capability[]> = Object.fromEntries(Object.entries(TRACKER_KINDS).map(([k, v]) => [k, v.capabilities]));

const NAMES: Record<Capability, string> = { board: "a project board", branches: "branches", pulls: "pull requests", checks: "check runs", releases: "releases", tags: "tags", alerts: "security alerts" };

/** Problems of `$.features` against the (unpruned) flow and the tracker. */
export function featureProblems(d: WorkspaceDoc, raw: { chart: Chart; options: FlowOptions }, caps = TRACKER_CAPABILITIES): string[] {
  const errs: string[] = [];
  const f = resolve(d.features);
  const known = featuresOf(raw.chart, raw.options);
  // every repository's tracker must do what a feature needs (a mixed workspace: each kind once)
  const kinds = [...new Set(d.tracker.repos.map((r) => (typeof r === "object" && r.type) || d.tracker.type || "github"))];
  const flowName = "preset" in d.flow ? `'${d.flow.preset}'` : "inline";
  for (const k of FEATURES) {
    if (!f[k]) continue;
    if (!known.has(k)) errs.push(`$.features.${k}: the ${flowName} flow has no feature '${k}'.`);
    const need = [...NEEDS[k as FeatureName], ...(k === "releases" && f.releases?.checks.length ? (["checks"] as Capability[]) : [])];
    for (const kind of kinds) {
      const lacks = [...new Set(need.filter((c) => !(caps[kind] ?? []).includes(c)))];
      if (lacks.length) errs.push(`$.features.${k}: the tracker '${kind}' cannot do ${lacks.map((c) => NAMES[c]).join(" or ")}.`);
    }
  }
  if (f.securityAlertTickets && !kinds.some((k) => (caps[k] ?? []).includes("alerts"))) errs.push(`$.features.securityAlertTickets: the tracker '${kinds.join("' or '")}' cannot do ${NAMES.alerts}.`);
  const r = f.releases;
  if (r?.source === "tag" && !r.tag) errs.push("$.features.releases.tag: is required when source is 'tag'.");
  if (r?.testedTag && r.testedTag === r.tag) errs.push("$.features.releases.testedTag: must differ from releases.tag, which marks the published build.");
  const u = f.uiReview;
  if (u && !u.paths.length && !u.addedFiles.length && !u.addedLines.length) errs.push("$.features.uiReview: name at least one of paths, addedFiles or addedLines.");
  u?.addedLines.forEach((x, i) => {
    const p = typeof x === "string" ? x : x.pattern;
    try {
      new RegExp(p);
    } catch {
      errs.push(`$.features.uiReview.addedLines[${i}]${typeof x === "string" ? "" : ".pattern"}: '${p}' is no regular expression.`);
    }
  });
  const kind = d.tracker.type ?? "github";
  const own = new Set(d.tracker.repos.filter((r) => typeof r === "string" || (r.type ?? kind) === kind).map((r) => (typeof r === "string" ? r : r.repo)));
  f.dependencyTickets?.repos.forEach((x, i, all) => {
    const at = `$.features.dependencyTickets.repos[${i}]: '${x}'`;
    if (!TRACKER_KINDS[kind].repo.test(x)) errs.push(`${at} is no ${TRACKER_KINDS[kind].name} repository (${TRACKER_KINDS[kind].repoForm}).`);
    else if (all.indexOf(x) !== i) errs.push(`${at} is listed twice.`);
    else if (own.has(x)) errs.push(`${at} is a repository of the workspace; its pull requests become tickets already.`);
  });
  const t = f.userFeedback;
  const key = d.features?.userFeedback === undefined && d.features?.untrustedReports ? "untrustedReports" : "userFeedback";
  if (t && !(t.role in raw.options.roles)) errs.push(`$.features.${key}.role: '${t.role}' is no role of the flow.`);
  return errs;
}
