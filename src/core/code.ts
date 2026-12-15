// Guards, actions and housekeeping of the code features (docs/configuration.md, "Features"): branches and pull
// requests, CI checks, releases and the tested tag, paths on the main branch, UI review, dependency and security alert
// tickets, user feedback.
// Each reaches the tracker of the ticket's repository through its optional capabilities.
import { capability, type Change, type Issue, type PullRequest, type Release, type SecurityAlert } from "../ports/tracker";
import { type Card, parseCard } from "./card";
import { after, begin, listed, rowsOf, waiting } from "./commits";
import type { Action, Caller, Ctx, Guard } from "./engine";
import { Fail } from "./errors";
import { glob } from "./features";
import { type Repo, SLOT } from "./repos";
import type { Flowee, Ticket } from "./service";
import { fill } from "./text";

const s7 = (s: string) => s.slice(0, 7);
const DEP = /^Pull request: ([\w.\/-]+)?#(\d+)\s*$/m;
const vars = (c: Ctx) => (c.data.vars ??= {}) as Record<string, string>;
const local = (f: Flowee, id: number) => f.tracker.at(id);
const suffixOf = (f: Flowee, n: number) => fill(f.flow.options.commitSuffix, { n });

/** The ticket's branch (feature pullRequests). */
export const branchOf = (f: Flowee, id: number) => fill(f.s.features.pullRequests?.branch ?? "flowee/{n}", { n: local(f, id).n });

/** The pull request a dependency ticket's body names: in a listed extra repository, else in the ticket's own. */
function depOf(f: Flowee, t: Ticket): { repo: Repo; number: number } | null {
  const m = DEP.exec(t.issue.body ?? "");
  const repo = m && (m[1] ? f.extras.find((r) => r.repo === m[1]) : local(f, t.n).repo);
  return m && repo ? { repo, number: Number(m[2]) } : null;
}

/** The extra repository of a dependency ticket's pull request, undefined for a pull request of the workspace. */
const extraOf = (f: Flowee, t: Ticket) => f.extras.find((r) => r === depOf(f, t)?.repo);
/** The repository of the ticket's pull request. */
const pullRepo = (f: Flowee, t: Ticket) => depOf(f, t)?.repo ?? local(f, t.n).repo;
/** A pull request as messages name it: `#p`, `<repo>#p` in an extra repository. */
const pullName = (f: Flowee, t: Ticket, n: number) => `${extraOf(f, t)?.repo ?? ""}#${n}`;

/** The ticket's pull request: the one its body names (a dependency ticket), else the one from its branch. */
async function pullOf(c: Ctx): Promise<PullRequest | null> {
  if (c.data.pull !== undefined) return c.data.pull as PullRequest | null;
  const { repo } = local(c.f, c.t.n);
  const dep = depOf(c.f, c.t);
  let p: PullRequest | null = null;
  if (dep) p = await capability(dep.repo.tracker, "pulls").get(dep.number);
  else if (c.f.s.features.pullRequests) p = await capability(repo.tracker, "pulls").forBranch(branchOf(c.f, c.t.n));
  c.data.pull = p;
  return p;
}

type Verdict = { state: "green" | "pending" | "failed" | "none"; detail: string };

async function checksOf(f: Flowee, repo: Repo, sha: string, names: string[]): Promise<Verdict> {
  const runs = await readChecks(f, repo, sha);
  const want = names.length ? names.map((n) => runs.find((r) => r.name === n) ?? { name: n, status: "queued" as const, conclusion: null }) : runs;
  if (!want.length) return { state: "none", detail: "" };
  const say = (xs: typeof want) => xs.map((r) => `${r.name} (${r.conclusion ?? r.status.replace("_", " ")})`).join(", ");
  const failed = want.filter((r) => r.status === "completed" && !["success", "neutral", "skipped"].includes(String(r.conclusion)));
  if (failed.length) return { state: "failed", detail: say(failed) };
  const pending = want.filter((r) => r.status !== "completed");
  if (pending.length) return { state: "pending", detail: say(pending) };
  return { state: "green", detail: "" };
}

/** A commit's checks; a token that may not read them refuses, and the owner is told once until a read works again. */
async function readChecks(f: Flowee, repo: Repo, sha: string) {
  const checks = capability(repo.tracker, "checks");
  const key = `checks:denied:${repo.repo}`;
  try {
    const out = await checks.forCommit(sha);
    f.db.exec("DELETE FROM meta WHERE k = ?", key);
    return out;
  } catch (e) {
    if (!(e instanceof Fail && e.code === "forbidden") || metaOf(f, key)) throw e;
    setMeta(f, key, String(f.clock.now()));
    const name = f.tracker.multi ? `${repo.alias} (${repo.repo})` : repo.repo;
    await f.envoy?.notice?.(`Checks of ${name} cannot be read: give the token ${checks.permission ?? "read access to them"}.`).catch((x) => console.warn("checks notice", x));
    throw e;
  }
}

function requireGreen(v: Verdict, sha: string) {
  if (v.state === "failed") throw new Fail(422, "checks_failed", `Checks failed on ${s7(sha)}: ${v.detail}; fix them first.`);
  if (v.state === "pending") throw new Fail(422, "checks_pending", `Checks of ${s7(sha)} are not done yet: ${v.detail}; wait and try again.`);
  if (v.state === "none") throw new Fail(422, "checks_pending", `No checks reported on ${s7(sha)} yet; wait and try again.`);
}

/** The ticket's commits: those ending with its suffix, plus merge commits recorded for it. */
async function ticketShas(f: Flowee, t: Ticket): Promise<string[]> {
  const handed = f.db.rows<{ sha: string }>("SELECT sha FROM handed WHERE n = ?", t.n).map((r) => r.sha);
  return [...new Set([...(await f.commitsOf(t)), ...handed])];
}

/** The published build of a repository: its version and the commit it was built from. */
export async function published(f: Flowee, repo: Repo): Promise<{ version: string; sha: string } | null> {
  const r = f.s.features.releases;
  if (!r) return null;
  if (r.source === "tag") {
    const sha = await capability(repo.tracker, "tags").get(String(r.tag));
    return sha ? { version: `${r.tag} ${s7(sha)}`, sha } : null;
  }
  const [rel] = await capability(repo.tracker, "releases").recent(r.prerelease, r.tags);
  return rel ? built(repo, rel) : null;
}

async function built(repo: Repo, rel: Release) {
  const sha = rel.sha ?? (await capability(repo.tracker, "tags").get(rel.tag));
  return sha ? { version: rel.name, sha } : null;
}

/**
 * The first version that has every commit of the ticket, for the card's `📦 In <version> or later`: the oldest of
 * the recent releases (newest first, the walk stops at the first one lacking a commit) that contains them all, or
 * the published tag. Null when no published build has them all yet, or the ticket has no commits.
 */
export async function firstVersion(f: Flowee, t: Ticket): Promise<string | null> {
  const r = f.s.features.releases;
  const { repo } = local(f, t.n);
  const shas = await ticketShas(f, t);
  if (!r || !shas.length) return null;
  const has = async (b: { sha: string } | null) => {
    if (!b) return false;
    for (const s of shas) if (!(await repo.tracker.contains(s, b.sha))) return false;
    return true;
  };
  if (r.source === "tag") {
    const b = await published(f, repo);
    return (await has(b)) ? (b as { version: string }).version : null;
  }
  let first: string | null = null;
  for (const rel of await capability(repo.tracker, "releases").recent(r.prerelease, r.tags)) {
    const b = await built(repo, rel);
    if (!(await has(b))) break;
    first = rel.name;
  }
  return first;
}

/** Commits of the ticket the published build lacks (all of them when nothing is published). */
async function unreleased(c: Ctx): Promise<string[]> {
  const { repo } = local(c.f, c.t.n);
  const shas = await ticketShas(c.f, c.t);
  if (!shas.length) return [];
  const rel = await published(c.f, repo);
  const out: string[] = [];
  for (const s of shas) if (!rel || !(await repo.tracker.contains(s, rel.sha))) out.push(s);
  return out;
}

/** Why a ticket's changes need the owner's eyes (feature uiReview). */
export function uiReasons(changes: Change[], u: NonNullable<Flowee["s"]["features"]["uiReview"]>): string[] {
  const any = (gs: string[], p: string) => gs.some((g) => glob(g).test(p));
  const lines = u.addedLines.map((x) => (typeof x === "string" ? { re: new RegExp(x) } : { re: new RegExp(x.pattern), paths: x.paths }));
  const why: string[] = [];
  for (const ch of changes) {
    if (any(u.ignore, ch.path)) continue;
    if (any(u.paths, ch.path)) why.push(`UI file: ${ch.path}`);
    else if (ch.status === "A" && any(u.addedFiles, ch.path)) why.push(`new file: ${ch.path}`);
    else {
      const here = lines.filter((x) => !x.paths || any(x.paths, ch.path));
      const l = ch.added.find((x) => here.some((y) => y.re.test(x)));
      if (l !== undefined) why.push(`new UI element in ${ch.path}: ${l.trim().slice(0, 80)}`);
    }
  }
  return [...new Set(why)];
}

function untrustedLabel(f: Flowee) {
  return f.s.features.userFeedback?.label;
}

export const CODE_GUARDS: Record<string, Guard> = {
  pullRequestOpen: {
    kind: "check",
    async run(c) {
      const p = await pullOf(c);
      if (!p || p.state !== "open")
        throw new Fail(422, "no_pull_request", `No open pull request for ${c.f.label(c.t.n)}${depOf(c.f, c.t) ? "" : ` from ${branchOf(c.f, c.t.n)}`}; push the branch and run pr first.`);
      vars(c).pull = `${pullName(c.f, c.t, p.number)} at ${s7(p.headSha)}`;
      return true;
    },
  },
  checksGreen: {
    kind: "check",
    async run(c) {
      const p = await pullOf(c);
      if (!p) throw new Fail(422, "no_pull_request", `${c.f.label(c.t.n)} has no pull request to check.`);
      requireGreen(await checksOf(c.f, pullRepo(c.f, c.t), p.headSha, c.f.s.features.pullRequests?.checks ?? []), p.headSha);
      return true;
    },
  },
  merged: {
    kind: "check",
    async run(c) {
      const p = await pullOf(c);
      if (!p || p.state !== "merged" || !p.mergeSha)
        throw new Fail(422, "not_merged", `${p ? `Pull request ${pullName(c.f, c.t, p.number)}` : "The pull request"} of ${c.f.label(c.t.n)} is not merged yet; merge it first.`);
      const extra = extraOf(c.f, c.t);
      // an extra repository's merge commit is no commit of the workspace: kept apart from `handed`
      if (extra) setMeta(c.f, `deps:handed:${c.t.n}`, `${extra.repo}@${p.mergeSha}`);
      else {
        c.f.db.exec("INSERT OR IGNORE INTO handed VALUES (?, ?)", c.t.n, p.mergeSha);
        c.data.commits = [p.mergeSha];
      }
      vars(c).pull = `${pullName(c.f, c.t, p.number)}, merged as ${s7(p.mergeSha)}`;
      return true;
    },
  },
  isDependencyTicket: { kind: "selector", run: (c) => !!depOf(c.f, c.t) },
  buildTested: {
    kind: "check",
    async run(c, p) {
      const build = String(c.input.build);
      const pr = c.f.s.features.pullRequests?.merger === "flow" && !depOf(c.f, c.t) ? await pullOf(c) : null;
      if (pr?.state === "open") {
        const t = local(c.f, c.t.n).repo.tracker;
        if (p.contains !== false && !(await t.contains(pr.headSha, build)))
          throw new Fail(422, "not_in_build", `Build ${s7(build)} lacks the head ${s7(pr.headSha)} of pull request #${pr.number}; pull and test again.`);
        if (p.contains === false && !(await t.contains(build, pr.headSha)) && !(await t.contains(build, c.f.branch(c.t.n))))
          throw new Fail(422, "not_in_build", `Build ${s7(build)} is neither on pull request #${pr.number} nor on ${c.f.branch(c.t.n)}.`);
        vars(c).pull = `#${pr.number} at ${s7(pr.headSha)}`;
        return true;
      }
      // a retried pass: its merge went through before a later tracker write failed
      if (pr?.state === "merged" && pr.mergeSha && pr.headSha === build) {
        c.f.db.exec("INSERT OR IGNORE INTO handed VALUES (?, ?)", c.t.n, pr.mergeSha);
        vars(c).merge = s7(pr.mergeSha);
        c.out.merged = pr.mergeSha;
        return true;
      }
      const t = local(c.f, c.t.n).repo.tracker;
      const main = c.f.branch(c.t.n);
      if (!(await t.contains(build, main))) throw new Fail(422, "not_in_build", `Build ${s7(build)} is not on ${main}; push it and test again.`);
      if (p.contains !== false)
        for (const x of await ticketShas(c.f, c.t))
          if (!(await t.contains(x, build))) throw new Fail(422, "not_in_build", `Build ${s7(build)} lacks ${s7(x)} (${c.f.label(c.t.n)}); pull and test again.`);
      return true;
    },
  },
  uiChanged: {
    kind: "selector",
    async run(c) {
      const u = c.f.s.features.uiReview;
      if (!u) return false;
      const { repo } = local(c.f, c.t.n);
      const pr = c.f.s.features.pullRequests ? await pullOf(c) : null;
      let changes: Change[];
      if (pr?.state === "open") changes = await capability(pullRepo(c.f, c.t).tracker, "pulls").files(pr.number);
      else {
        changes = [];
        for (const s of await ticketShas(c.f, c.t)) changes.push(...(await capability(repo.tracker, "branches").changes(s)));
      }
      const why = uiReasons(changes, u);
      if (why.length) vars(c).ui = `\n\nNeeds the owner's review (the board passes it on):\n${why.slice(0, 15).map((w) => `- ${w}`).join("\n")}`;
      return why.length > 0;
    },
  },
  inRelease: { kind: "selector", run: async (c) => (await unreleased(c)).length === 0 },
  awaitsRelease: {
    kind: "selector",
    run: async (c) => !!c.f.s.features.releases?.hold && (c.data.card as Card | undefined)?.kind === "test" && (await unreleased(c)).length > 0,
  },
  cardKind: { kind: "selector", run: (c, p) => ((p.kinds as string[]) ?? []).includes(String((c.data.card as Card | undefined)?.kind)) },
  hasCard: {
    kind: "selector",
    async run(c) {
      for (const cm of [...(await c.f.tracker.comments(c.t.n))].reverse()) {
        try {
          c.data.card = parseCard(cm.body, c.f.s.texts.cardHeading, !!c.f.flow.options.cards?.includes("sample"));
          c.data.commentId = cm.id;
          return true;
        } catch {}
      }
      return false;
    },
  },
  /**
   * The paths in input `field` exist on the ticket's main branch, each under `root` (a path into a container, x.7z/a,
   * needs the container); with none given, the ticket must carry `unlessLabel`. The paths go into the comment as
   * `{paths}` under `heading`. Refusals use `code` and name the paths as `what`.
   */
  pathsExist: {
    kind: "check",
    async run(c, p) {
      const root = String(p.root ?? "");
      const unless = p.unlessLabel === undefined ? undefined : String(p.unlessLabel);
      const code = String(p.code ?? "no_paths");
      const what = String(p.what ?? "paths");
      const paths = (c.input[String(p.field ?? "paths")] as string[] | undefined) ?? [];
      if (!paths.length) {
        if (unless !== undefined && c.t.issue.labels.includes(unless)) return true;
        throw new Fail(422, code, `${c.f.label(c.t.n)} needs ${what}${unless !== undefined ? ` (or the '${unless}' label)` : ""}.`);
      }
      const outside = paths.filter((x) => !x.startsWith(root));
      if (outside.length) throw new Fail(400, "bad_request", `${what.replace(/^\w/, (x) => x.toUpperCase())} start with ${root}: ${outside.join(", ")}.`);
      const { repo } = local(c.f, c.t.n);
      const br = capability(repo.tracker, "branches");
      const missing: string[] = [];
      for (const x of paths) {
        const parts = x.replace(/^\/+|\/+$/g, "").split("/");
        let found = false;
        // a path may point into a container (x.7z/inner/file): the container itself must exist
        for (let i = parts.length; i > 0 && !found; i--) {
          const prefix = parts.slice(0, i).join("/");
          if (prefix.length >= root.replace(/\/$/, "").length) found = await br.exists(repo.branch, prefix);
        }
        if (!found) missing.push(x);
      }
      if (missing.length) throw new Fail(422, code, `Not on ${repo.branch} yet: ${missing.join(", ")}.`);
      vars(c).paths = `\n\n${String(p.heading ?? "Paths")}:\n${paths.map((x) => `- \`${x}\``).join("\n")}`;
      return true;
    },
  },
  untrusted: { kind: "selector", run: (c) => !!untrustedLabel(c.f) && c.t.issue.labels.includes(String(untrustedLabel(c.f))) },
  isUntrusted: {
    kind: "check",
    run(c) {
      const l = untrustedLabel(c.f);
      if (!l || !c.t.issue.labels.includes(l)) throw new Fail(409, "not_untrusted", `${c.f.label(c.t.n)} has no '${l ?? "untrusted"}' label.`);
      return true;
    },
  },
  trusted: {
    kind: "selector",
    run: (c) => {
      const u = c.f.s.features.userFeedback;
      if (!u || !c.t.issue.labels.includes(u.label)) return true;
      // without automatic triage a new ticket with the label waits for a human: nobody takes it from the queue
      if (!u.autoTriage && c.t.state === c.f.flow.initial) return false;
      return c.caller.role === u.role;
    },
  },
};

export const CODE_ACTIONS: Record<string, Action> = {
  /** Opens the ticket's pull request from its branch, or updates its title; answers `pull`. */
  async openPull(c) {
    const { repo, n } = local(c.f, c.t.n);
    const branch = branchOf(c.f, c.t.n);
    if (!(await capability(repo.tracker, "branches").head(branch))) throw new Fail(422, "no_branch", `Push ${branch} first; it does not exist on the tracker.`);
    const pulls = capability(repo.tracker, "pulls");
    const title = `${c.t.issue.title}${suffixOf(c.f, n)}`;
    let p = await pulls.forBranch(branch);
    if (p?.state === "open") {
      if (p.title !== title) await pulls.update(p.number, { title });
    } else p = await pulls.create(branch, repo.branch, title, `Closes #${n}`);
    c.data.pull = p;
    c.out.pull = { number: p.number, url: p.url, branch };
  },

  /** Merges the ticket's open pull request (subject ending with the ticket suffix); no-op without one. */
  async mergePull(c) {
    const p = await pullOf(c);
    if (!p || p.state !== "open") return;
    const { n } = local(c.f, c.t.n);
    const extra = extraOf(c.f, c.t);
    const repo = pullRepo(c.f, c.t);
    const pr = c.f.s.features.pullRequests;
    const sfx = suffixOf(c.f, n);
    const subject = extra || p.title.trimEnd().endsWith(sfx.trim()) ? p.title : `${p.title}${sfx}`;
    const sha = await capability(repo.tracker, "pulls").merge(p.number, pr?.method ?? "merge", subject);
    if (pr?.deleteBranch ?? true) await capability(repo.tracker, "branches").remove(p.head);
    if (!extra) c.f.db.exec("INSERT OR IGNORE INTO handed VALUES (?, ?)", c.t.n, sha);
    c.data.pull = { ...p, state: "merged", mergeSha: sha };
    vars(c).merge = s7(sha);
    c.out.merged = sha;
  },

  /** Moves the tested tag (feature releases, testedTag); answers `tested`. */
  async moveTag(c) {
    const moved = await moveTestedTag(c.f);
    if (moved.length) c.out.tested = moved[0];
  },

  /** The untrusted label goes: the reviewing role checked the text. */
  async markChecked(c) {
    const l = untrustedLabel(c.f);
    if (!l) return;
    const fresh = await c.f.tracker.issue(c.t.n);
    if (fresh.labels.includes(l)) await c.f.tracker.update(c.t.n, { labels: fresh.labels.filter((x) => x !== l) }, `removing '${l}' from ${c.f.label(c.t.n)}`);
  },
};

/** What `show` adds for the code features: the branch, the pull request and its checks. */
export async function codeView(f: Flowee, t: Ticket): Promise<Record<string, unknown>> {
  const dep = depOf(f, t);
  if (!f.s.features.pullRequests && !(dep && f.s.features.dependencyTickets)) return {};
  const c = f.ctx({ instance: "", role: "" }, t, "show");
  const p = await pullOf(c);
  const out: Record<string, unknown> = dep ? {} : { branch: branchOf(f, t.n) };
  if (p) {
    const v = p.state === "open" ? await checksOf(f, pullRepo(f, t), p.headSha, f.s.features.pullRequests?.checks ?? []) : null;
    out.pull = { number: p.number, url: p.url, state: p.state, head: p.headSha, ...(v ? { checks: v.state, ...(v.detail ? { waiting: v.detail } : {}) } : {}) };
  } else out.pull = null;
  return out;
}

/** The reviewing role also gets every free ticket with untrusted text, in any state, after its own queue. */
export function untrustedQueue(f: Flowee, c: Caller, issues: Issue[], out: Issue[]): Issue[] {
  const u = f.s.features.userFeedback;
  if (!u?.autoTriage || c.role !== u.role) return out;
  const mine = new Set(out.map((i) => i.n));
  const claims = new Map(f.rows<{ n: number; instance: string }>("SELECT n, instance FROM claims").map((r) => [r.n, r.instance]));
  const extra = issues.filter((i) => i.labels.includes(u.label) && !mine.has(i.n) && (claims.get(i.n) ?? c.instance) === c.instance && f.stateOrNull(i) !== null);
  return [...out, ...extra.sort((a, b) => (a.n % SLOT) - (b.n % SLOT) || a.n - b.n)];
}

/**
 * Moves the tested tag of every repository forward over its main branch, commit by commit, up to the first commit
 * that belongs to a ticket still in an untested state; it lands on the newest such commit that is not of a skipped
 * type and (with `releases.checks`) has those checks green. The shas it moved to.
 */
export async function moveTestedTag(f: Flowee, repos: Repo[] = f.tracker.list): Promise<string[]> {
  const r = f.s.features.releases;
  if (!r?.testedTag) return [];
  const moved: string[] = [];
  const tagRe = new RegExp(
    `${f.flow.options.commitSuffix
      .replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
      .replace("\\{n\\}", "(\\d+)")}\\s*$`,
  );
  const skip = new RegExp(`^(${r.skip.map((x) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|") || "(?!)"})(\\([^)]*\\))?!?:`);
  for (const repo of repos) {
    const key = `tag:failed:${repo.repo}`;
    try {
      const tags = capability(repo.tracker, "tags");
      if (!listed(f, repo)) await begin(f, repo, []);
      const base = await tags.get(r.testedTag);
      let rows = base ? after(f, repo, base) : null;
      if (!rows) {
        if (await waiting(f, repo)) continue;
        rows = base ? rowsOf(f, repo) : rowsOf(f, repo).slice(-20);
      }
      const states = new Map<number, string>();
      const stateOf = async (n: number) => {
        if (!states.has(n)) {
          let st = f.flow.closed;
          try {
            st = f.stateOf(await f.tracker.issue(f.tracker.id(repo, n)));
          } catch {}
          states.set(n, st);
        }
        return states.get(n) as string;
      };
      const handedBy = new Map(f.rows<{ n: number; sha: string }>("SELECT n, sha FROM handed").map((x) => [x.sha, x.n % SLOT]));
      const allowed: string[] = [];
      for (const cm of rows) {
        const refs = [Number(tagRe.exec(cm.subject)?.[1]), handedBy.get(cm.sha)].filter((x): x is number => !!x);
        let untested = false;
        for (const n of refs) if (f.flow.meta(await stateOf(n)).untested) untested = true;
        if (untested) break;
        if (!skip.test(cm.subject)) allowed.push(cm.sha);
      }
      let target: string | undefined;
      for (const sha of allowed.reverse()) {
        if (!r.checks.length || (await checksOf(f, repo, sha, r.checks)).state === "green") {
          target = sha;
          break;
        }
      }
      if (target && target !== base) {
        await tags.move(r.testedTag, target);
        moved.push(target);
      }
      f.db.exec("DELETE FROM meta WHERE k = ?", key);
    } catch (e) {
      console.error("tested tag", repo.repo, e);
      if (metaOf(f, key)) continue;
      setMeta(f, key, String(f.clock.now()));
      const name = f.tracker.multi ? `${repo.alias} (${repo.repo})` : repo.repo;
      await f.envoy?.notice?.(`The tested tag of ${name} could not be moved: ${(e as Error).message}`).catch((x) => console.warn("tag notice", x));
    }
  }
  return moved;
}

/** One ticket per open pull request of the configured authors (feature dependencyTickets), filed once. */
export async function fileDependencyTickets(f: Flowee, repos: Repo[] = f.tracker.list) {
  if (!f.s.features.dependencyTickets) return;
  for (const repo of repos) {
    const pulls = repo.tracker.pulls;
    if (!pulls) continue;
    for (const p of await pulls.open()) await fileDependencyTicket(f, repo, p);
  }
  // the extra repositories ride on the first repository's listing: their tickets are filed there
  if (!repos.includes(f.tracker.list[0])) return;
  for (const repo of f.extras) {
    const key = `deps:denied:${repo.repo}`;
    let open: PullRequest[];
    try {
      open = await capability(repo.tracker, "pulls").open();
      f.db.exec("DELETE FROM meta WHERE k = ?", key);
    } catch (e) {
      console.warn(`Pull requests of ${repo.repo} cannot be read: ${(e as Error).message}`);
      if (e instanceof Fail && ["forbidden", "not_found"].includes(e.code) && !metaOf(f, key)) {
        setMeta(f, key, String(f.clock.now()));
        await f.envoy?.notice?.(`Dependency pull requests of ${repo.repo} cannot become tickets: ${e.message}`).catch((x) => console.warn("deps notice", x));
      }
      continue;
    }
    for (const p of open) await fileDependencyTicket(f, repo, p);
  }
}

/** The dependency ticket of one pull request, when its author is configured and it has none yet. */
export async function fileDependencyTicket(f: Flowee, repo: Repo, p: PullRequest) {
  const d = f.s.features.dependencyTickets;
  const key = `deps:${repo.repo}#${p.number}`;
  if (!d || p.state !== "open" || !d.authors.includes(p.author) || f.rows("SELECT 1 FROM meta WHERE k = ?", key).length) return;
  const m = f.flow.meta(f.flow.initial);
  // a pull request of an extra repository: named with its path, filed in the workspace's first repository
  const extra = f.extras.includes(repo);
  const at = extra ? repo.repo : "";
  const title = `deps${extra ? `(${at})` : ""}: ${p.title}`.slice(0, 100) + (extra ? ` (${at}#${p.number})` : ` (PR #${p.number})`);
  const body = `Pull request: ${at}#${p.number}\n\n${p.url}\n\n## Acceptance\n- the pull request is merged with its checks green\n- the app still works with the new version`;
  const i = await f.tracker.createIn(extra ? f.tracker.list[0] : repo, title, body, [...(m.label ? [m.label] : []), ...d.labels]);
  f.entered(i.n, f.flow.initial);
  if (m.status && f.tracker.board) await f.tracker.board.setStatus(i, m.status);
  f.db.exec("INSERT OR REPLACE INTO meta VALUES (?, ?)", key, String(i.n));
}

const ALERT = /^Security alert: #(\d+)\s*$/m;
const HOUR = 3600e3;
const metaOf = (f: Flowee, k: string) => f.rows<{ v: string }>("SELECT v FROM meta WHERE k = ?", k)[0]?.v;
const setMeta = (f: Flowee, k: string, v: string) => void f.db.exec("INSERT OR REPLACE INTO meta VALUES (?, ?)", k, v);
const alertKey = (repo: Repo, n: number) => `alert:${repo.repo}#${n}`;

/** Every open security alert becomes a ticket, filed once (feature securityAlertTickets); per repository at most every checkHours. */
export async function fileAlertTickets(f: Flowee, repos: Repo[] = f.tracker.list) {
  const a = f.s.features.securityAlertTickets;
  if (!a) return;
  const now = f.clock.now();
  for (const repo of repos) {
    const alerts = repo.tracker.alerts;
    const key = `alerts:checked:${repo.repo}`;
    if (!alerts || now - Number(metaOf(f, key) ?? 0) < a.checkHours * HOUR) continue;
    // set first: a failing check waits its hours too instead of retrying every pass
    setMeta(f, key, String(now));
    const open = await readAlerts(f, repo, () => alerts.open());
    if (!open?.length) continue;
    const filed = await alertTickets(f, repo);
    for (const al of open) await fileAlertTicket(f, repo, al, filed);
  }
}

/** The alert a delivery names, re-read: a ticket when it is open and has none. */
export async function fileAlertTicketOf(f: Flowee, repo: Repo, number: number) {
  const alerts = repo.tracker.alerts;
  if (!f.s.features.securityAlertTickets || !alerts || metaOf(f, alertKey(repo, number))) return;
  let al: SecurityAlert | null;
  try {
    al = await readAlerts(f, repo, () => alerts.get(number));
  } catch (e) {
    if (e instanceof Fail && e.code === "not_found") return;
    throw e;
  }
  if (al) await fileAlertTicket(f, repo, al, await alertTickets(f, repo));
}

/** The repository's open tickets that name an alert (`Security alert: #a`): alert -> ticket. */
async function alertTickets(f: Flowee, repo: Repo): Promise<Map<number, number>> {
  const out = new Map<number, number>();
  for (const i of await f.events.openIssues()) {
    const m = Math.floor(i.n / SLOT) === repo.slot && ALERT.exec(i.body ?? "");
    if (m) out.set(Number(m[1]), i.n);
  }
  return out;
}

/** Reads the alerts; a token that may not: null, and the owner is told once until a read works again. */
async function readAlerts<T>(f: Flowee, repo: Repo, read: () => Promise<T>): Promise<T | null> {
  const key = `alerts:denied:${repo.repo}`;
  try {
    const out = await read();
    f.db.exec("DELETE FROM meta WHERE k = ?", key);
    return out;
  } catch (e) {
    if (!(e instanceof Fail && e.code === "forbidden")) throw e;
    if (metaOf(f, key)) return null;
    setMeta(f, key, String(f.clock.now()));
    console.warn("security alerts", repo.repo, e.message);
    const name = f.tracker.multi ? `${repo.alias} (${repo.repo})` : repo.repo;
    await f.envoy
      ?.notice?.(`Security alerts of ${name} cannot become tickets: the token may not read them, or Dependabot alerts are off there. Give the token ${repo.tracker.alerts?.permission}.`)
      .catch((x) => console.warn("alerts notice", x));
    return null;
  }
}

/** The ticket of one open alert, filed in the initial state unless the store or an open ticket's marker has it. */
async function fileAlertTicket(f: Flowee, repo: Repo, al: SecurityAlert, filed: Map<number, number>) {
  const a = f.s.features.securityAlertTickets;
  const key = alertKey(repo, al.number);
  if (!a || al.state !== "open" || metaOf(f, key)) return;
  const had = filed.get(al.number);
  if (had !== undefined) return setMeta(f, key, String(had));
  const m = f.flow.meta(f.flow.initial);
  const title = `security: ${al.package} (${al.severity}): ${al.summary}`.slice(0, 100) + ` (alert #${al.number})`;
  const body = [
    `Security alert: #${al.number}`,
    "",
    al.url,
    "",
    `- Package: \`${al.package}\` (${al.ecosystem}) in \`${al.manifest}\``,
    `- Severity: ${al.severity}`,
    `- Advisory: ${al.advisory}: ${al.summary}`,
    `- Fixed in: ${al.patched ?? "no fixed version yet"}`,
    "",
    "## Acceptance",
    "- the alert is closed: the dependency updated or replaced, or the alert dismissed with its reason",
    "- the app still works",
  ].join("\n");
  const i = await f.tracker.createIn(repo, title, body, [...new Set([...(m.label ? [m.label] : []), ...a.labels])]);
  f.entered(i.n, f.flow.initial);
  if (m.status && f.tracker.board) await f.tracker.board.setStatus(i, m.status);
  setMeta(f, key, String(i.n));
}
