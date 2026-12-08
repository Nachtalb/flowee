// The GitHub adapter's optional capabilities over the REST API: branches and files, pull requests, checks,
// releases, tags, Dependabot alerts. docs/adapters.md lists the fine-grained token permission each one needs.
import { Fail } from "../core/errors";
import { type Branches, type Change, type CheckRun, type Checks, type PullRequest, type PullRequests, RECENT_RELEASES, type Release, type Releases, type SecurityAlert, type SecurityAlerts, type Tags } from "../ports/tracker";
import type { GitHub } from "./tracker-github";

const gone = (e: unknown) => (e as { gh?: number }).gh === 404;
const enc = (path: string) => path.split("/").map(encodeURIComponent).join("/");

async function orNull<T>(p: Promise<T>): Promise<T | null> {
  try {
    return await p;
  } catch (e) {
    if (gone(e)) return null;
    throw e;
  }
}

interface GhPull {
  number: number;
  title: string;
  body: string | null;
  html_url: string;
  head: { ref: string; sha: string };
  base: { ref: string };
  state: "open" | "closed";
  merged_at: string | null;
  user: { login: string };
}

const pull = (p: GhPull): PullRequest => ({
  number: p.number,
  title: p.title,
  body: p.body ?? "",
  url: p.html_url,
  head: p.head.ref,
  headSha: p.head.sha,
  base: p.base.ref,
  state: p.merged_at ? "merged" : p.state,
  mergeSha: null,
  author: p.user.login,
});

const STATUS: Record<string, Change["status"]> = { added: "A", removed: "D", renamed: "R" };

export class GitHubBranches implements Branches {
  constructor(private gh: GitHub) {}

  async head(name: string) {
    const r = await orNull(this.gh.req<{ object: { sha: string } }>("GET", `${this.gh.r}/git/ref/heads/${enc(name)}`, `the branch ${name}`));
    return r?.object.sha ?? null;
  }

  async exists(ref: string, path: string) {
    return (await orNull(this.gh.req("GET", `${this.gh.r}/contents/${enc(path)}?ref=${encodeURIComponent(ref)}`, `${path} on ${ref}`))) !== null;
  }

  async changes(sha: string): Promise<Change[]> {
    const c = await this.gh.req<{ files?: GhFile[] }>("GET", `${this.gh.r}/commits/${sha}`, `the changes of ${sha.slice(0, 7)}`);
    return toChanges(c.files ?? []);
  }

  async remove(name: string) {
    await orNull(this.gh.req("DELETE", `${this.gh.r}/git/refs/heads/${enc(name)}`, `deleting the branch ${name}`));
  }
}

type GhFile = { filename: string; status: string; patch?: string };

const toChanges = (files: GhFile[]): Change[] =>
  files.map((f) => ({
    status: STATUS[f.status] ?? "M",
    path: f.filename,
    added: (f.patch ?? "")
      .split("\n")
      .filter((l) => l.startsWith("+") && !l.startsWith("+++"))
      .map((l) => l.slice(1)),
  }));

export class GitHubPulls implements PullRequests {
  constructor(private gh: GitHub) {}

  /** API 2026-03-10 dropped `merge_commit_sha` from pull requests: a merged one's commit is its `merged` event's. */
  private async withMerge(p: PullRequest): Promise<PullRequest> {
    if (p.state !== "merged") return p;
    let sha: string | null = null;
    for (let page = 1; page <= 30; page++) {
      const batch = await this.gh.req<{ event: string; commit_id: string | null }[]>("GET", `${this.gh.r}/issues/${p.number}/events?per_page=100&page=${page}`, `the events of pull request #${p.number}`);
      for (const e of batch) if (e.event === "merged" && e.commit_id) sha = e.commit_id;
      if (batch.length < 100) break;
    }
    return { ...p, mergeSha: sha };
  }

  async files(n: number): Promise<Change[]> {
    const all: GhFile[] = [];
    // GitHub lists at most 3000 files, 100 per page
    for (let page = 1; page <= 30; page++) {
      const batch = await this.gh.req<GhFile[]>("GET", `${this.gh.r}/pulls/${n}/files?per_page=100&page=${page}`, `the files of pull request #${n}`);
      all.push(...batch);
      if (batch.length < 100) break;
    }
    return toChanges(all);
  }

  async forBranch(branch: string) {
    const owner = this.gh.r.split("/")[2];
    const all = await this.gh.req<GhPull[]>("GET", `${this.gh.r}/pulls?state=all&head=${encodeURIComponent(`${owner}:${branch}`)}&per_page=100`, `the pull requests of ${branch}`);
    const ps = all.map(pull).sort((a, b) => Number(b.state === "open") - Number(a.state === "open") || b.number - a.number);
    return ps[0] ? this.withMerge(ps[0]) : null;
  }

  async get(number: number) {
    const p = await orNull(this.gh.req<GhPull>("GET", `${this.gh.r}/pulls/${number}`, `pull request #${number}`));
    if (!p) throw new Fail(404, "not_found", `Pull request #${number} does not exist.`);
    return this.withMerge(pull(p));
  }

  async open() {
    const out: PullRequest[] = [];
    for (let page = 1; ; page++) {
      const batch = await this.gh.req<GhPull[]>("GET", `${this.gh.r}/pulls?state=open&per_page=100&page=${page}`, "the open pull requests").catch((e) => {
        // a fine-grained token without the repository is answered 404, like a repository that does not exist
        if ([403, 404].includes((e as { gh?: number }).gh ?? 0))
          throw new Fail(403, "forbidden", `The token may not read the pull requests, or the repository does not exist; it needs the repository permission "Pull requests: read" there.`);
        throw e;
      });
      out.push(...batch.map(pull));
      if (batch.length < 100) return out;
    }
  }

  async create(head: string, base: string, title: string, body: string) {
    return pull(await this.gh.req<GhPull>("POST", `${this.gh.r}/pulls`, `opening the pull request of ${head}`, { head, base, title, body }));
  }

  async update(number: number, patch: { title?: string; body?: string }) {
    await this.gh.req("PATCH", `${this.gh.r}/pulls/${number}`, `updating pull request #${number}`, patch);
  }

  async merge(number: number, method: "merge" | "squash" | "rebase", subject?: string) {
    try {
      const body = subject ? { merge_method: method, commit_title: subject } : { merge_method: method };
      return (await this.gh.req<{ sha: string }>("PUT", `${this.gh.r}/pulls/${number}/merge`, `merging pull request #${number}`, body)).sha;
    } catch (e) {
      const code = (e as { gh?: number }).gh;
      if (code === 405 || code === 409 || code === 422)
        throw new Fail(409, "not_mergeable", `GitHub refused to merge pull request #${number} (${code}): it is not mergeable or its head moved.`);
      throw e;
    }
  }
}

type GhJob = { id: number; name: string; status: string; conclusion: CheckRun["conclusion"] };

// Actions jobs, not check runs: a fine-grained token cannot hold "Checks", and job names are the check runs' names.
export class GitHubChecks implements Checks {
  permission = 'the repository permission "Actions: read" (fine-grained token)';

  constructor(private gh: GitHub) {}

  async forCommit(sha: string): Promise<CheckRun[]> {
    const at = sha.slice(0, 7);
    const denied = (e: unknown): never => {
      if ((e as { gh?: number }).gh === 403) throw new Fail(403, "forbidden", `The token may not read the GitHub Actions runs of ${at}; it needs ${this.permission}.`);
      throw e;
    };
    const { workflow_runs } = await this.gh
      .req<{ workflow_runs: { id: number }[] }>("GET", `${this.gh.r}/actions/runs?head_sha=${sha}&per_page=100`, `the Actions runs of ${at}`)
      .catch(denied);
    const jobs = await Promise.all(
      workflow_runs.map((w) => this.gh.req<{ jobs: GhJob[] }>("GET", `${this.gh.r}/actions/runs/${w.id}/jobs?per_page=100`, `the jobs of Actions run ${w.id}`).catch(denied)),
    );
    const out = new Map<string, CheckRun>();
    // job ids grow, so the highest is the newest (a re-run)
    for (const j of jobs.flatMap((x) => x.jobs).sort((a, b) => b.id - a.id))
      if (!out.has(j.name)) out.set(j.name, { name: j.name, status: j.status === "completed" || j.status === "in_progress" ? j.status : "queued", conclusion: j.conclusion });
    // check runs add third-party check apps where the token may read them
    const runs = await this.gh
      .req<{ check_runs: { name: string; status: CheckRun["status"]; conclusion: CheckRun["conclusion"] }[] }>("GET", `${this.gh.r}/commits/${sha}/check-runs?per_page=100`, `the checks of ${at}`)
      .catch((e) => {
        if ([403, 404].includes((e as { gh?: number }).gh ?? 0)) return { check_runs: [] };
        throw e;
      });
    const st = await this.gh.req<{ statuses: { context: string; state: string }[] }>("GET", `${this.gh.r}/commits/${sha}/status`, `the statuses of ${at}`);
    for (const r of runs.check_runs) if (!out.has(r.name)) out.set(r.name, { name: r.name, status: r.status, conclusion: r.conclusion });
    for (const s of st.statuses)
      if (!out.has(s.context))
        out.set(s.context, s.state === "pending" ? { name: s.context, status: "in_progress", conclusion: null } : { name: s.context, status: "completed", conclusion: s.state === "success" ? "success" : "failure" });
    return [...out.values()];
  }
}

export class GitHubReleases implements Releases {
  constructor(private gh: GitHub) {}

  async recent(prerelease = false, tags: string[] = []): Promise<Release[]> {
    type Gh = { tag_name: string; name: string | null; body: string | null; html_url: string; published_at: string; created_at: string; draft?: boolean; prerelease?: boolean };
    // listed tags are read one by one, so no number of other releases pushes them out of the list (newest created first, as it is)
    const rs = tags.length
      ? (await Promise.all([...new Set(tags)].map((t) => orNull(this.gh.req<Gh>("GET", `${this.gh.r}/releases/tags/${enc(t)}`, `the release ${t}`)))))
          .filter((r) => r !== null)
          .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))
      : await this.gh.req<Gh[]>("GET", `${this.gh.r}/releases?per_page=${RECENT_RELEASES + 10}`, "the releases");
    return rs
      .filter((r) => !r.draft && (prerelease || !r.prerelease))
      .slice(0, RECENT_RELEASES)
      .map((r) => ({ tag: r.tag_name, name: r.name || r.tag_name, sha: /build from `?([0-9a-f]{40})/.exec(r.body ?? "")?.[1] ?? null, body: r.body ?? "", url: r.html_url, publishedAt: r.published_at }));
  }
}

export class GitHubTags implements Tags {
  constructor(private gh: GitHub) {}

  async get(name: string) {
    const r = await orNull(this.gh.req<{ object: { sha: string; type: string } }>("GET", `${this.gh.r}/git/ref/tags/${enc(name)}`, `the tag ${name}`));
    if (!r) return null;
    if (r.object.type !== "tag") return r.object.sha;
    return (await this.gh.req<{ object: { sha: string } }>("GET", `${this.gh.r}/git/tags/${r.object.sha}`, `the tag ${name}`)).object.sha;
  }

  async move(name: string, sha: string) {
    if ((await this.get(name)) === null) await this.gh.req("POST", `${this.gh.r}/git/refs`, `creating the tag ${name}`, { ref: `refs/tags/${name}`, sha });
    else await this.gh.req("PATCH", `${this.gh.r}/git/refs/tags/${enc(name)}`, `moving the tag ${name}`, { sha, force: true });
  }
}

interface GhAlert {
  number: number;
  state: SecurityAlert["state"];
  html_url: string;
  dependency: { package: { ecosystem: string; name: string }; manifest_path: string };
  security_advisory: { ghsa_id: string; summary: string; severity: string };
  security_vulnerability: { severity: string; first_patched_version: { identifier: string } | null };
}

const alert = (a: GhAlert): SecurityAlert => ({
  number: a.number,
  state: a.state,
  package: a.dependency.package.name,
  ecosystem: a.dependency.package.ecosystem,
  manifest: a.dependency.manifest_path,
  severity: a.security_vulnerability?.severity ?? a.security_advisory.severity,
  summary: a.security_advisory.summary,
  advisory: a.security_advisory.ghsa_id,
  patched: a.security_vulnerability?.first_patched_version?.identifier ?? null,
  url: a.html_url,
});

/** Dependabot alerts (REST /dependabot/alerts, cursor-paged); 403 also when Dependabot alerts are off for the repository. */
export class GitHubAlerts implements SecurityAlerts {
  permission = 'the repository permission "Dependabot alerts: Read-only" (fine-grained token; classic: security_events, or repo for a private repository)';

  constructor(private gh: GitHub) {}

  private refused(e: unknown, list: boolean): never {
    const s = (e as { gh?: number }).gh;
    if (s === 403 || (list && s === 404)) throw new Fail(403, "forbidden", `The token may not read the Dependabot alerts, or they are off for the repository; it needs ${this.permission}.`);
    throw e;
  }

  async open(): Promise<SecurityAlert[]> {
    const all = await this.gh.linked<GhAlert>(`${this.gh.r}/dependabot/alerts?state=open&per_page=100`, "the open Dependabot alerts").catch((e) => this.refused(e, true));
    return all.map(alert);
  }

  async get(number: number): Promise<SecurityAlert> {
    const a = await orNull(this.gh.req<GhAlert>("GET", `${this.gh.r}/dependabot/alerts/${number}`, `Dependabot alert #${number}`)).catch((e) => this.refused(e, false));
    if (!a) throw new Fail(404, "not_found", `Dependabot alert #${number} does not exist.`);
    return alert(a);
  }
}
