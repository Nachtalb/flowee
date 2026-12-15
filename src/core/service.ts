// One workspace's ticket flow: the commands of the HTTP API, the queues, the lease reaper. Tracker, chat, storage
// and time come in through ports; the chart decides every transition.
import type { Clock } from "../ports/clock";
import type { Commit, Issue } from "../ports/tracker";
import type { Secrets } from "../ports/secrets";
import type { Store } from "../ports/store";
import { parseCard } from "./card";
import { BUILTIN, type Flow, type InputRule } from "./chart";
import { type Repo, type Repos, SLOT } from "./repos";
import { type Caller, type Ctx, check, fire, pick } from "./engine";
import { codeView, untrustedQueue } from "./code";
import { listedOf, record } from "./commits";
import { Webhooks } from "./events";
import { Agents } from "./agents";
import { housekeeping } from "./housekeeping";
import { Fail } from "./errors";
import type { Settings } from "./settings";
import { fill, iso, or, stripper } from "./text";

export interface Ticket {
  n: number;
  issue: Issue;
  state: string;
}

/** The owner's side (the envoy) as the flow sees it. */
export interface Inbox {
  sendCard(n: number): Promise<"sent" | "queued">;
  /** Marks an open item answered; whether it was open. */
  markAnswered(n: number): boolean;
  closeCards(n: number): Promise<void>;
  tick(): Promise<void>;
  setup(): Promise<Record<string, string>>;
  /** A one-line note to the owner (webhooks off or back on). */
  notice?(text: string): Promise<void>;
  /** Tells the owner of the tickets closed since the last call; never throws. */
  closes?(): Promise<void>;
}

export type Body = Record<string, unknown>;
const SHA = /^[0-9a-f]{40}$/;
const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");

export class Flowee {
  envoy?: Inbox;
  readonly flow: Flow;
  /** Webhooks, the mirror of open tickets and the listings' schedule (src/core/events.ts). */
  readonly events = new Webhooks(this);
  readonly strip: (text: string) => string;
  /** The workspace's agents: the document's and those created with the project key. */
  readonly agents: Agents;
  /** features.dependencyTickets.repos: never repositories of the workspace (no slot, no issues, no webhook). */
  extras: Repo[] = [];

  constructor(
    public s: Settings,
    public tracker: Repos,
    public db: Store,
    public clock: Clock,
    public secrets: Secrets,
  ) {
    this.flow = s.flow;
    this.agents = new Agents(db, s.flow, s.instances);
    const signs = Object.keys(this.flow.options.roles).map((r) => this.signWord(r));
    this.strip = stripper([...new Set([...signs, "Owner"])]);
    tracker.written = (w) => this.events.follow(w);
  }

  signWord(role: string) {
    return fill(this.flow.options.roles[role]?.sign ?? role, { owner: this.s.texts.owner });
  }

  /** The caller's text with any signature it wrote itself removed, signed with its role (or `by`: who answered in a group). */
  sign(role: string, text: string, by?: string) {
    return `${by ?? this.signWord(role)}: ${this.strip(text)}`;
  }

  /** `#12`, or `app#12` in a workspace with several repositories. */
  label = (id: number) => this.tracker.label(id);
  /** The ticket as the API writes it. */
  ref = (id: number) => this.tracker.ref(id);
  /** The branch the ticket's commits land on. */
  branch = (id: number) => this.tracker.at(id).repo.branch;

  rows = <R extends Record<string, unknown>>(q: string, ...a: (string | number | null)[]) => this.db.rows(q, ...a) as unknown as R[];

  // ---- tickets ----

  stateOf(i: Issue): string {
    if (!i.open) return this.flow.closed;
    const s = this.flow.states.filter((x) => {
      const l = this.flow.meta(x).label;
      return l && i.labels.includes(l);
    });
    if (s.length > 1)
      throw new Fail(409, "two_states", `${this.label(i.n)} has two state labels (${s.map((x) => this.flow.meta(x).label).join(", ")}); fix it by hand.`);
    return s[0] ?? this.flow.initial;
  }

  stateOrNull(i: Issue): string | null {
    try {
      return this.stateOf(i);
    } catch {
      return null;
    }
  }

  async ticket(n: number): Promise<Ticket> {
    const issue = await this.tracker.issue(n);
    return { n, issue, state: this.stateOf(issue) };
  }

  claim(n: number) {
    return this.rows<{ n: number; instance: string; role: string; since: number; touched: number }>("SELECT * FROM claims WHERE n = ?", n)[0];
  }

  claimView(n: number) {
    const c = this.claim(n);
    return c ? { n: this.ref(n), instance: c.instance, since: iso(c.since), touched: iso(c.touched) } : null;
  }

  entered(n: number, state: string, at = this.clock.now()) {
    this.db.exec("INSERT OR REPLACE INTO entered VALUES (?, ?, ?)", n, state, at);
    this.woke(n, state);
  }

  /** The ticket may have become ready again: its wake key changes. Without `state` the stored one stays. */
  woke(n: number, state?: string) {
    if (state === undefined) this.db.exec("UPDATE wakes SET seq = seq + 1 WHERE n = ?", n);
    else this.db.exec("INSERT INTO wakes VALUES (?, ?, 1) ON CONFLICT (n) DO UPDATE SET state = excluded.state, seq = seq + 1", n, state);
  }

  /** `flowee:<workspace>:<ref>:<seq>`; a state other than the stored one (a hand-set label) is a new becoming-ready. */
  wakeKey(n: number, state: string) {
    const w = this.rows<{ state: string; seq: number }>("SELECT state, seq FROM wakes WHERE n = ?", n)[0];
    if (w?.state !== state) this.woke(n, state);
    const seq = w?.state === state ? w.seq : w ? w.seq + 1 : 1;
    return `flowee:${this.s.id}:${this.ref(n)}:${seq}`;
  }

  /** An owner answer was recorded after the ticket last entered `state`. */
  answered(n: number, state: string): boolean {
    const e = this.rows<{ state: string; ts: number }>("SELECT state, ts FROM entered WHERE n = ?", n)[0];
    const since = e?.state === state ? e.ts : 0;
    return this.rows("SELECT 1 FROM answers WHERE n = ? AND ts >= ?", n, since).length > 0;
  }

  answers(n: number) {
    return this.rows<{ ts: number; text: string }>("SELECT ts, text FROM answers WHERE n = ? ORDER BY id", n).map((a) => ({ ts: iso(a.ts), text: a.text }));
  }

  origin(n: number) {
    const o = this.rows<{ origin: string; instance: string; ts: number }>("SELECT * FROM origins WHERE n = ?", n)[0];
    return o ? { from: o.origin, instance: o.instance, ts: iso(o.ts) } : undefined;
  }

  /** Shas of the ticket's commits on the main branch, oldest first (Flowee's list of them, src/core/commits.ts). */
  async commitsOf(t: Ticket): Promise<string[]> {
    return listedOf(this, t.n);
  }

  ctx(caller: Caller, t: Ticket, event: string, input: Body = {}): Ctx {
    return { f: this, t, caller, event, input, from: t.state, to: t.state, data: {}, out: {} };
  }

  // ---- queues ----

  /** What `next` would hand out to the caller, in order. */
  async queueOf(c: Caller, issues: Issue[], open = new Set(issues.map((i) => i.n))): Promise<Issue[]> {
    const claims = new Map(this.rows<{ n: number; instance: string }>("SELECT n, instance FROM claims").map((r) => [r.n, r.instance]));
    const free = (i: Issue) => (claims.get(i.n) ?? c.instance) === c.instance;
    const states = this.flow.states
      .filter((s) => this.flow.meta(s).claimable?.role === c.role)
      .sort((a, b) => (this.flow.meta(a).claimable?.rank ?? 0) - (this.flow.meta(b).claimable?.rank ?? 0));
    const out: Issue[] = [];
    for (const s of states) {
      const cl = this.flow.meta(s).claimable;
      let xs = issues.filter((i) => this.stateOrNull(i) === s && free(i)).sort(byNumber);
      if (cl?.sort === "handover") {
        const at = (i: Issue) => this.rows<{ ts: number }>("SELECT ts FROM origins WHERE n = ?", i.n)[0]?.ts ?? Date.parse(i.updatedAt);
        xs = xs.sort((a, b) => at(a) - at(b) || byNumber(a, b));
      }
      for (const i of xs) {
        if (cl?.when && !(await check(cl.when, { ...this.ctx(c, { n: i.n, issue: i, state: s }, "next"), open }))) continue;
        out.push(i);
      }
    }
    return untrustedQueue(this, c, issues, out);
  }

  /** Every claiming role's queue for a caller that holds nothing: what `next` would hand out, nobody's claim. */
  async readyOf(issues: Issue[], open?: Set<number>) {
    const out: { i: Issue; role: string; state: string }[] = [];
    for (const role of Object.keys(this.flow.options.roles).filter((r) => r !== this.flow.options.ownerRole))
      for (const i of await this.queueOf({ instance: "", role }, issues, open)) out.push({ i, role, state: this.stateOf(i) });
    return out;
  }

  /** `GET /v1/ready`: the ready work of every role, the claims and the agents; no claim, no `seen`. */
  async ready() {
    const { issues, source } = await this.events.forQueue();
    const since = (i: Issue, state: string) => {
      const e = this.rows<{ state: string; ts: number }>("SELECT state, ts FROM entered WHERE n = ?", i.n)[0];
      return e?.state === state ? iso(e.ts) : i.updatedAt;
    };
    const lease = this.flow.options.leaseHours * 3600e3;
    return {
      ready: (await this.readyOf(issues)).map(({ i, role, state }) => ({ n: this.ref(i.n), role, state, key: this.wakeKey(i.n, state), since: since(i, state) })),
      held: this.rows<{ n: number; instance: string; role: string; touched: number }>("SELECT n, instance, role, touched FROM claims ORDER BY n").map((c) => ({
        n: this.ref(c.n),
        role: c.role,
        agent: c.instance,
        touched: iso(c.touched),
        expires: iso(c.touched + lease),
      })),
      agents: this.agents.list().map((a) => ({ name: a.name, role: a.role, paused: a.paused, holds: this.agents.holds(a.name).map(this.ref) })),
      source,
    };
  }

  /** The roles that can take the ticket with `next` now, after a command moved it or dropped its claim. */
  async wakeOf(t: Ticket) {
    if (t.state === this.flow.closed) return [];
    const labels = new Set(this.flow.states.map((s) => this.flow.meta(s).label).filter(Boolean));
    const own = this.flow.meta(t.state).label;
    // the issue as the label write left it: the read before the command still has the old labels
    const i = { ...t.issue, open: true, labels: [...t.issue.labels.filter((l) => !labels.has(l)), ...(own ? [own] : [])] };
    const open = new Set((await this.events.openIssues()).map((x) => x.n));
    open.add(t.n);
    return (await this.readyOf([i], open)).map((r) => ({ role: r.role, n: this.ref(t.n), key: this.wakeKey(t.n, r.state) }));
  }

  view(t: Ticket, resumed: boolean) {
    const answers = this.answers(t.n);
    const o = this.flow.meta(t.state).review ? this.origin(t.n) : undefined;
    return { n: this.ref(t.n), title: t.issue.title, state: t.state, resumed, ...(o ? { origin: o } : {}), ...(answers.length ? { answers } : {}) };
  }

  // ---- commands ----

  need(c: Caller, cmd: string) {
    const roles = this.flow.options.commands[cmd]?.roles ?? [];
    if (!roles.includes(c.role))
      throw new Fail(403, "wrong_role", `Only ${or(roles.map((r) => this.flow.options.roles[r]?.who ?? r))} may use ${cmd}.`);
  }

  isRead = (cmd: string) => !!this.flow.options.commands[cmd]?.read;
  isCommand = (cmd: string) => Object.hasOwn(this.flow.options.commands, cmd);

  /** The body's fields checked against the command's input rules, in order (`n` first). */
  input(c: Caller, cmd: string, b: Body, data: Body): Body {
    const out: Body = {};
    for (const [field, rule] of Object.entries(this.flow.options.commands[cmd]?.input ?? {})) out[field] = this.field(c, field, rule, b[field], data);
    return out;
  }

  private field(c: Caller, name: string, rule: InputRule, v: unknown, data: Body): unknown {
    const t = str(v);
    switch (typeof rule === "string" ? rule : "for-roles") {
      case "optional":
        return t;
      case "for-roles":
        if (!(rule as { required: string[] }).required.includes(c.role)) return t;
      // falls through
      case "required":
      case "card":
        if (!t) throw new Fail(422, "comment_required", "This step needs a comment.");
        if (rule === "card") data.card = parseCard(t, this.s.texts.cardHeading, !!this.flow.options.cards?.includes("sample"));
        return t;
      case "text":
        if (!t) throw new Fail(422, "comment_required", "The answer needs text.");
        return t;
      case "body":
        if (!t) throw new Fail(400, "bad_request", `${name} must not be empty.`);
        return t;
      case "title":
        if (v === undefined) return undefined;
        if (t.length < 1 || t.length > 120) throw new Fail(400, "bad_request", `${name} must be 1 to 120 characters.`);
        return t;
      case "sha":
        if (!SHA.test(t)) throw new Fail(400, "bad_request", `${name} must be a 40-character commit sha.`);
        return t;
      case "gates": {
        const g = v as { sha?: unknown; ok?: unknown } | undefined;
        if (!g || typeof g !== "object" || typeof g.sha !== "string" || typeof g.ok !== "boolean")
          throw new Fail(400, "bad_request", `${name} must be {sha, ok} from the client's gates command.`);
        return { sha: g.sha, ok: g.ok };
      }
      case "flag":
        if (v !== undefined && typeof v !== "boolean") throw new Fail(400, "bad_request", `${name} must be true or false.`);
        return v === true;
      case "paths":
        if (v === undefined) return [];
        if (!Array.isArray(v) || v.some((p) => typeof p !== "string" || !p.trim())) throw new Fail(400, "bad_request", `${name} must be a list of paths.`);
        return v.map((p: string) => p.trim());
    }
    return t;
  }

  /** One API command for an authenticated caller; the response fields besides `ok`. */
  async run(c: Caller, cmd: string, b: Body): Promise<Record<string, unknown>> {
    this.need(c, cmd);
    switch (cmd) {
      case "whoami":
        return { instance: c.instance, role: c.role };
      case "queue":
        return this.queue(c);
      case "show":
        return this.show(this.tracker.need(b.n));
      case "next":
        return this.next(c);
      case "file":
        return this.file(str(b.title), str(b.body), b.repo);
    }
    const n = this.tracker.need(b.n);
    const data: Body = {};
    const input = this.input(c, cmd, b, data);
    const pushed = b.pushed === undefined ? undefined : this.pushedOf(b.pushed);
    const t = await this.ticket(n);
    if (pushed) await this.report(this.tracker.at(n).repo, pushed);
    const x = this.ctx(c, t, cmd, input);
    Object.assign(x.data, data);
    const held = !!this.claim(n);
    await fire(x);
    if (t.state === this.flow.closed) await this.envoy?.closes?.();
    const withState = this.flow.options.commands[cmd]?.state !== false;
    const moved = x.from !== t.state || (held && !this.claim(n));
    return { ...(withState ? { state: t.state } : {}), ...x.out, ...(moved ? { wake: await this.wakeOf(t) } : {}) };
  }

  /** `POST /v1/pushed`: the client's report of a push to the main branch of the repository `origin` names. */
  async pushed(b: Body) {
    const p = this.pushedOf(b);
    const origin = str(b.origin).replace(/\/+$/, "").replace(/\.git$/i, "").toLowerCase();
    const repo = this.tracker.multi ? this.tracker.list.find((r) => [`/`, `:`].some((x) => origin.endsWith(x + r.repo.toLowerCase()))) : this.tracker.list[0];
    if (!repo) return { recorded: 0 };
    await this.report(repo, p);
    return { recorded: p.commits.length };
  }

  /** A report's `before` and `commits`, shape-checked. */
  pushedOf(v: unknown): { before: string; commits: Commit[] } {
    const p = v as { before?: unknown; commits?: unknown } | null;
    const cs = p?.commits as { sha?: unknown; subject?: unknown }[];
    if (!p || typeof p !== "object" || typeof p.before !== "string" || !SHA.test(p.before) || !Array.isArray(cs) || cs.length < 1 || cs.length > 250 || cs.some((c) => !c || typeof c.sha !== "string" || !SHA.test(c.sha) || typeof c.subject !== "string"))
      throw new Fail(400, "bad_request", "pushed must be {before: a 40-character sha, commits: 1 to 250 of {sha, subject}}.");
    return { before: p.before, commits: cs.map((c) => ({ sha: c.sha as string, subject: c.subject as string })) };
  }

  private async report(repo: Repo, p: { before: string; commits: Commit[] }) {
    await record(this, repo, p.commits[p.commits.length - 1].sha, p).catch((e) => console.error("commits", repo.repo, e));
  }

  async queue(c: Caller) {
    const { issues, source } = await this.events.forQueue();
    const mine = this.rows<{ n: number; since: number; touched: number }>("SELECT n, since, touched FROM claims WHERE instance = ? ORDER BY since", c.instance)[0];
    const out: Record<string, unknown> = {
      role: c.role,
      queue: (await this.queueOf(c, issues)).map((i) => this.ref(i.n)),
      claim: mine ? { n: this.ref(mine.n), since: iso(mine.since), touched: iso(mine.touched) } : null,
    };
    if (this.flow.options.inboxRoles.includes(c.role)) out.inbox = this.inbox(issues).sort(byNumber).map((i) => this.ref(i.n));
    out.source = source;
    return out;
  }

  inbox(issues: Issue[]) {
    return issues.filter((i) => {
      const s = this.stateOrNull(i);
      return s !== null && this.flow.meta(s).inbox;
    });
  }

  async show(n: number) {
    const t = await this.ticket(n);
    const open = new Set<number>();
    const deps = this.tracker.dependsOn(t.n, t.issue.body);
    for (const d of deps) {
      try {
        if ((await this.tracker.issue(d)).open) open.add(d);
      } catch (e) {
        if (!(e instanceof Fail) || e.code !== "not_found") throw e;
      }
    }
    return {
      n: this.ref(t.n),
      title: t.issue.title,
      state: t.state,
      claim: this.claimView(t.n),
      depends_on: deps.map(this.ref),
      blocked_by: [...open].map(this.ref),
      commits: await this.commitsOf(t),
      ...(this.flow.meta(t.state).review ? { origin: this.origin(t.n) ?? null } : {}),
      answers: this.answers(t.n),
      ...(await codeView(this, t)),
    };
  }

  async next(c: Caller) {
    const own = this.rows<{ n: number }>("SELECT n FROM claims WHERE instance = ? ORDER BY since", c.instance)[0];
    if (own) {
      try {
        const t = await this.ticket(own.n);
        if (this.flow.meta(t.state).holder === c.role) return { ticket: this.view(t, true) };
      } catch (e) {
        if (!(e instanceof Fail) || !["not_found", "two_states"].includes(e.code)) throw e;
      }
      this.db.exec("DELETE FROM claims WHERE n = ?", own.n);
    }
    const [i] = await this.queueOf(c, await this.tracker.openIssues());
    if (!i) return { ticket: null };
    const t: Ticket = { n: i.n, issue: i, state: this.stateOf(i) };
    await fire(this.ctx(c, t, "next"));
    return { ticket: this.view(t, false) };
  }

  /** Files a ticket in the repository `repo` names (the first one by default). */
  async file(title: string, body: string, repo?: unknown) {
    const i = await this.fileIssue(title, body, repo);
    return { n: this.ref(i.n), url: i.url, wake: await this.wakeOf({ n: i.n, issue: i, state: this.flow.initial }) };
  }

  async fileIssue(title: string, body: string, repo?: unknown): Promise<Issue> {
    if (title.length < 1 || title.length > 120) throw new Fail(400, "bad_request", "title must be 1 to 120 characters.");
    if (!body) throw new Fail(400, "bad_request", "body must not be empty.");
    const m = this.flow.meta(this.flow.initial);
    const i = await this.tracker.createIn(this.tracker.repo(repo), title, body, m.label ? [m.label] : []);
    this.entered(i.n, this.flow.initial);
    if (m.status && this.tracker.board) await this.tracker.board.setStatus(i, m.status);
    return i;
  }

  /** The owner's words on a ticket (API or chat): the `answer` event as the owner. */
  /** The owner's answer; `by`: the signature of the team member who gave it in a group (default the owner's). */
  async answer(n: number, words: string, via: string, by?: string) {
    const role = this.flow.options.ownerRole;
    const t = await this.ticket(n);
    const x = this.ctx({ instance: role, role }, t, "answer", { text: words });
    x.data.via = via;
    if (by) x.data.signature = by;
    await fire(x);
    return { state: t.state };
  }

  // ---- cron: lease reaper, the envoy's poll, pruning, the chat profile ----

  async reap() {
    const o = this.flow.options;
    const now = this.clock.now();
    for (const cl of this.rows<{ n: number; instance: string; role: string }>("SELECT n, instance, role FROM claims WHERE touched < ?", now - o.leaseHours * 3600e3)) {
      try {
        if (cl.role !== o.reaper.role) {
          const t = await this.ticket(cl.n);
          const x = this.ctx({ instance: o.reaper.role, role: o.reaper.role }, t, o.reaper.event);
          x.data.claim = cl.instance;
          if (this.flow.meta(t.state).holder === cl.role && (await pick(this.flow, x))) await fire(x);
        }
        // a claim the expire transition did not already drop (a board claim): the ticket is ready again
        if (this.db.exec("DELETE FROM claims WHERE n = ? AND instance = ?", cl.n, cl.instance).rowsWritten) this.woke(cl.n);
      } catch (e) {
        console.error("reaper", cl.n, e);
      }
    }
  }

  /**
   * The scheduled work: the reaper, queued webhook events, the listings that are due (polling, or the reconcile
   * of a webhook repository) with the housekeeping of the repositories listed, the envoy's minute, pruning. The
   * cron runs it with `force` (polled repositories are listed on every call, as before); the workspace's alarm
   * without, at the time `wakeAt()` names, so a webhook workspace makes no tracker call until something is due.
   */
  async cron(force = true) {
    const now = this.clock.now();
    await this.reap();
    await this.events.drain();
    const due = await this.events.scheduled(force);
    if (due.length) await housekeeping(this, due).catch((e) => console.error("housekeeping", e));
    if (this.envoy) await this.envoy.tick().catch((e) => console.error("envoy tick", e));
    this.db.exec("DELETE FROM idem WHERE ts < ?", now - 24 * 3600e3);
    this.db.exec("DELETE FROM updates WHERE ts < ?", now - 7 * 24 * 3600e3);
    if (this.envoy) await this.envoy.setup().catch((e) => console.error("setup", e));
  }

  /** When the alarm runs `cron(false)` next: queued events, the earliest lease expiry, a reconcile, the next hour (digest, pruning). */
  wakeAt(): number {
    const now = this.clock.now();
    const lease = this.rows<{ t: number | null }>("SELECT MIN(touched) AS t FROM claims")[0]?.t;
    if (this.rows("SELECT 1 FROM hook_events LIMIT 1").length) return now;
    const at = [Math.floor(now / 3600e3 + 1) * 3600e3, this.events.next(), lease == null ? undefined : lease + this.flow.options.leaseHours * 3600e3 + 1000];
    // something due that failed (the tracker down) is retried in a minute, not in a tight loop
    return Math.max(now + 60e3, Math.min(...at.filter((x): x is number => x !== undefined)));
  }
}

/** Lower number first across repositories; the same number: the repository listed first. */
export const byNumber = (a: Issue, b: Issue) => (a.n % SLOT) - (b.n % SLOT) || a.n - b.n;

export { BUILTIN };
