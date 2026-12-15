// The fake GitHub's code side: branches, files, commit changes, pull requests, checks, releases and tags.
import type { FakeGitHub } from "./fake";

type Pull = {
  number: number;
  title: string;
  body: string | null;
  html_url: string;
  head: { ref: string; sha: string };
  base: { ref: string };
  state: "open" | "closed";
  merged_at: string | null;
  user: { login: string };
  mergeable: boolean;
};

export class FakeCode {
  branches = new Map<string, string>();
  /** The commits a branch has beyond main, oldest first. */
  commitsOn = new Map<string, string[]>();
  /** sha -> index of the main commit it is based on (branch commits are not on main). */
  based = new Map<string, number>();
  files = new Set<string>();
  changes = new Map<string, { filename: string; status: string; patch?: string }[]>();
  pulls: Pull[] = [];
  checks = new Map<string, { name: string; status: string; conclusion: string | null }[]>();
  /** sha -> its Actions workflow runs (oldest first), each run's jobs. */
  runs = new Map<string, { id: number; jobs: { id: number; name: string; status: string; conclusion: string | null }[] }[]>();
  statuses = new Map<string, { context: string; state: string }[]>();
  /** What check-runs answers instead of its list (403: a fine-grained token, which cannot hold "Checks"). */
  checkRunsStatus?: number;
  /** The token may read the Actions runs (else 403, as GitHub answers a token without "Actions: read"). */
  actionsAllowed = true;
  /** Newest first, as the API lists them. */
  releases: { tag_name: string; name: string; body: string; html_url: string; published_at: string; created_at: string; draft?: boolean; prerelease?: boolean }[] = [];
  tags = new Map<string, string>();
  merged: { number: number; method: string; title?: string }[] = [];
  /** pull request number -> its merge commit, answered as the issue's `merged` event */
  mergeSha = new Map<number, string>();
  private n = 0;

  constructor(private gh: FakeGitHub) {
    gh.extra = (m, p, b, u) => this.handle(m, p, b, u);
  }

  /** A commit on a branch (based on main's head), the branch pointing at it. */
  push(branch: string, files: Record<string, string> = {}): string {
    const sha = `b${String(++this.n).padStart(39, "0")}`;
    this.commitsOn.set(branch, [...(this.branches.has(branch) ? (this.commitsOn.get(branch) ?? []) : []), sha]);
    this.branches.set(branch, sha);
    this.based.set(sha, this.gh.main.length - 1);
    this.changes.set(
      sha,
      Object.entries(files).map(([filename, patch]) => ({ filename, status: patch.startsWith("A:") ? "added" : "modified", patch: patch.replace(/^A:/, "") })),
    );
    return sha;
  }

  pr(branch: string, title: string, author = "dev"): Pull {
    const number = 1000 + this.pulls.length + 1;
    const p: Pull = {
      number,
      title,
      body: "",
      html_url: `https://github.com/${this.gh.repo}/pull/${number}`,
      head: { ref: branch, sha: this.branches.get(branch) ?? "" },
      base: { ref: "main" },
      state: "open",
      merged_at: null,
      user: { login: author },
      mergeable: true,
    };
    this.pulls.push(p);
    return p;
  }

  green(sha: string, ...names: string[]) {
    this.checks.set(sha, (names.length ? names : ["build"]).map((name) => ({ name, status: "completed", conclusion: "success" })));
  }

  /** A new Actions run on sha with these jobs (`name: status[/conclusion]`, e.g. `build: completed/success`). */
  run(sha: string, ...jobs: string[]) {
    const all = [...this.runs.values()].flat();
    let id = Math.max(0, ...all.flatMap((r) => r.jobs.map((j) => j.id)));
    const parsed = jobs.map((j) => {
      const [name, s] = j.split(": ");
      const [status, conclusion] = s.split("/");
      return { id: ++id, name, status, conclusion: conclusion ?? null };
    });
    this.runs.set(sha, [...(this.runs.get(sha) ?? []), { id: 500 + all.length + 1, jobs: parsed }]);
  }

  publish(name: string, sha: string) {
    this.releases.unshift({ tag_name: name, name, body: `Built from main.\n\nbuild from \`${sha}\``, html_url: `https://github.com/${this.gh.repo}/releases/${name}`, published_at: "2026-11-20T00:00:00Z", created_at: "2026-11-20T00:00:00Z" });
  }

  private idx(sha: string) {
    return this.gh.main.findIndex((c) => c.sha === sha);
  }

  handle(method: string, path: string, body: Record<string, any>, url: URL): Response | undefined {
    const R = `/repos/${this.gh.repo}`;
    if (!path.startsWith(`${R}/`)) return;
    const rest = decodeURIComponent(path.slice(R.length + 1));
    const ok = (b: unknown, status = 200) => Response.json(b, { status });
    const nf = () => ok({ message: "Not Found" }, 404);
    const pull = (p: Pull) => {
      const { mergeable, ...view } = p;
      return { ...view, head: { ...p.head, sha: this.branches.get(p.head.ref) ?? p.head.sha } };
    };
    let m: RegExpExecArray | null;
    if ((m = /^git\/ref\/heads\/(.+)$/.exec(rest)) && m[1] !== "main") return this.branches.has(m[1]) ? ok({ object: { sha: this.branches.get(m[1]) } }) : nf();
    if ((m = /^git\/refs\/heads\/(.+)$/.exec(rest)) && method === "DELETE") {
      this.branches.delete(m[1]);
      return new Response(null, { status: 204 });
    }
    if ((m = /^contents\/(.+)$/.exec(rest))) return this.files.has(m[1]) ? ok({ path: m[1] }) : nf();
    if ((m = /^commits\/(\w+)\/check-runs$/.exec(rest)))
      return this.checkRunsStatus ? ok({ message: "Resource not accessible by personal access token" }, this.checkRunsStatus) : ok({ check_runs: this.checks.get(m[1]) ?? [] });
    if ((m = /^commits\/(\w+)\/status$/.exec(rest))) return ok({ statuses: this.statuses.get(m[1]) ?? [] });
    if (rest.startsWith("actions/") && !this.actionsAllowed) return ok({ message: "Resource not accessible by personal access token" }, 403);
    if (rest === "actions/runs") {
      const runs = this.runs.get(url.searchParams.get("head_sha") ?? "") ?? [];
      return ok({ total_count: runs.length, workflow_runs: runs.map((r) => ({ id: r.id, head_sha: url.searchParams.get("head_sha") })).reverse() });
    }
    if ((m = /^actions\/runs\/(\d+)\/jobs$/.exec(rest))) {
      const r = [...this.runs.values()].flat().find((x) => x.id === Number(m![1]));
      return r ? ok({ total_count: r.jobs.length, jobs: r.jobs }) : nf();
    }
    if ((m = /^commits\/(.+)$/.exec(rest)) && this.branches.has(m[1])) return ok({ sha: this.branches.get(m[1]), commit: { message: `wip on ${m[1]}` } });
    if ((m = /^commits\/(\w+)$/.exec(rest)) && !["main", "master"].includes(m[1])) return this.changes.has(m[1]) ? ok({ sha: m[1], files: this.changes.get(m[1]) }) : ok({ sha: m[1], files: [] });
    if ((m = /^compare\/(\w+)\.\.\.(\w+)$/.exec(rest))) {
      const [a, b] = [m[1], m[2]];
      if (a === b) return ok({ status: "identical", total_commits: 0, commits: [] });
      const base = this.based.get(b);
      if (base !== undefined) return this.idx(a) >= 0 && this.idx(a) <= base ? ok({ status: "ahead" }) : ok({ status: "diverged" });
      if (this.based.has(a)) return ok({ status: "diverged" });
      return;
    }
    if (rest === "pulls" && method === "GET") {
      const head = url.searchParams.get("head")?.split(":")[1];
      const state = url.searchParams.get("state");
      return ok(this.pulls.filter((p) => (!head || p.head.ref === head) && (state === "all" || p.state === state)).map(pull));
    }
    if (rest === "pulls" && method === "POST") {
      const p = this.pr(body.head, body.title);
      p.body = body.body;
      p.base.ref = body.base;
      return ok(pull(p), 201);
    }
    if ((m = /^pulls\/(\d+)\/files$/.exec(rest))) {
      const p = this.pulls.find((x) => x.number === Number(m![1]));
      return p ? ok((this.commitsOn.get(p.head.ref) ?? []).flatMap((sha) => this.changes.get(sha) ?? [])) : nf();
    }
    if ((m = /^issues\/(\d+)\/events$/.exec(rest)) && this.pulls.some((p) => p.number === Number(m![1])))
      return ok(this.mergeSha.has(Number(m[1])) ? [{ event: "merged", commit_id: this.mergeSha.get(Number(m[1])) }] : []);
    if ((m = /^pulls\/(\d+)(\/merge)?$/.exec(rest))) {
      const p = this.pulls.find((x) => x.number === Number(m![1]));
      if (!p) return nf();
      if (m[2] && method === "PUT") {
        if (!p.mergeable || p.state !== "open") return ok({ message: "Pull Request is not mergeable" }, 405);
        const sha = this.gh.commit(body.commit_title ?? `Merge pull request #${p.number} from ${p.head.ref}`);
        Object.assign(p, { state: "closed", merged_at: "2026-11-21T00:00:00Z" });
        this.mergeSha.set(p.number, sha);
        this.merged.push({ number: p.number, method: body.merge_method, title: body.commit_title });
        return ok({ sha, merged: true });
      }
      if (method === "PATCH") Object.assign(p, body);
      return ok(pull(p));
    }
    if (rest === "releases") return ok(this.releases);
    if ((m = /^releases\/tags\/(.+)$/.exec(rest))) {
      const rel = this.releases.find((x) => x.tag_name === decodeURIComponent(m![1]) && !x.draft);
      return rel ? ok(rel) : nf();
    }
    if ((m = /^git\/ref\/tags\/(.+)$/.exec(rest))) return this.tags.has(m[1]) ? ok({ object: { sha: this.tags.get(m[1]), type: "commit" } }) : nf();
    if (rest === "git/refs" && method === "POST") {
      this.tags.set(String(body.ref).replace("refs/tags/", ""), body.sha);
      return ok({}, 201);
    }
    if ((m = /^git\/refs\/tags\/(.+)$/.exec(rest)) && method === "PATCH") {
      this.tags.set(m[1], body.sha);
      return ok({});
    }
    return;
  }
}

/** The fake GitHub's Dependabot alerts (/repos/R/dependabot/alerts), cursor-paged with a Link header as GitHub pages them. */
export class FakeAlerts {
  alerts: Record<string, any>[] = [];
  /** The token may read the alerts (else 403, as GitHub answers a token without "Dependabot alerts: read"). */
  allowed = true;

  constructor(private gh: FakeGitHub) {
    const before = gh.extra;
    gh.extra = (m, p, b, u) => this.handle(m, p, u) ?? before?.(m, p, b, u);
  }

  add(o: { number?: number; state?: string; name?: string; severity?: string; patched?: string | null } = {}) {
    const number = o.number ?? this.alerts.length + 1;
    const name = o.name ?? `pkg${number}`;
    const severity = o.severity ?? "high";
    const a = {
      number,
      state: o.state ?? "open",
      dependency: { package: { ecosystem: "npm", name }, manifest_path: "package-lock.json", scope: "runtime" },
      security_advisory: { ghsa_id: `GHSA-aaaa-bbbb-${String(number).padStart(4, "0")}`, cve_id: null, summary: `Prototype pollution in ${name}`, severity },
      security_vulnerability: { package: { ecosystem: "npm", name }, severity, vulnerable_version_range: "< 2.0.0", first_patched_version: o.patched === null ? null : { identifier: o.patched ?? "2.0.0" } },
      url: `https://api.github.com/repos/${this.gh.repo}/dependabot/alerts/${number}`,
      html_url: `https://github.com/${this.gh.repo}/security/dependabot/${number}`,
      created_at: "2026-11-01T00:00:00Z",
      updated_at: "2026-11-01T00:00:00Z",
    };
    this.alerts.push(a);
    return a;
  }

  handle(method: string, path: string, url: URL): Response | undefined {
    const R = `/repos/${this.gh.repo}/dependabot/alerts`;
    if (!path.startsWith(R) || method !== "GET") return;
    if (!this.allowed) return Response.json({ message: "Resource not accessible by personal access token" }, { status: 403 });
    if (path === R) {
      const state = url.searchParams.get("state");
      const per = Number(url.searchParams.get("per_page") ?? 30);
      const after = Number(url.searchParams.get("after") ?? 0);
      const all = this.alerts.filter((a) => !state || a.state === state);
      const page = all.slice(after, after + per);
      const headers: Record<string, string> = {};
      if (after + per < all.length) {
        const next = new URL(url);
        next.searchParams.set("after", String(after + per));
        headers.link = `<${next}>; rel="next"`;
      }
      return Response.json(page, { headers });
    }
    const a = this.alerts.find((x) => path === `${R}/${x.number}`);
    return a ? Response.json(a) : Response.json({ message: "Not Found" }, { status: 404 });
  }
}
