// In-memory stand-ins for the GitHub REST/GraphQL API and the Telegram Bot API, served through a fetch stub
// (the GitLab one is test/fake-gitlab.ts). The Worker and its Durable Object run in the test isolate, so replacing
// globalThis.fetch reaches them.
import { FakeGitLab } from "./fake-gitlab";

type FIssue = {
  number: number;
  title: string;
  body: string | null;
  state: "open" | "closed";
  state_reason: string | null;
  labels: { name: string }[];
  assignees: { login: string }[];
  created_at: string;
  updated_at: string;
  html_url: string;
  node_id: string;
  pull_request?: unknown;
  comments: { id: number; body: string }[];
};

export class FakeGitHub {
  issues = new Map<number, FIssue>();
  main: { sha: string; message: string }[] = []; // oldest first
  status = new Map<string, string>(); // node id -> project status
  fail?: (method: string, path: string) => number | Response | undefined;
  writes: string[] = [];
  /** The Authorization header of every request. */
  auth: string[] = [];
  /** Routes of the optional capabilities (test/fake-code.ts); answered before the routes below. */
  extra?: (method: string, path: string, body: Record<string, any>, url: URL) => Response | undefined;
  private nextComment = 1;
  private rewritten = 0;
  /** The commit listing answers 500: nothing may need it. */
  refuseListing = false;
  /** Compare requests answered. */
  compares = 0;

  constructor(public repo = "acme/shop") {}

  owns(path: string) {
    return path.startsWith(`/repos/${this.repo}/`) || path === `/repos/${this.repo}`;
  }

  add(o: Partial<FIssue> & { state_label?: string | string[] } = {}): FIssue {
    const number = o.number ?? this.issues.size + 1;
    const labels = [o.state_label ?? []].flat().map((name) => ({ name }));
    const i: FIssue = {
      number,
      title: o.title ?? `Ticket ${number}`,
      body: o.body ?? "## Acceptance\n- works",
      state: o.state ?? "open",
      state_reason: null,
      labels: [...labels, ...(o.labels ?? [])],
      assignees: o.assignees ?? [],
      created_at: "2026-11-01T00:00:00Z",
      updated_at: o.updated_at ?? `2026-11-02T00:00:${String(number % 60).padStart(2, "0")}Z`,
      html_url: `https://github.com/${this.repo}/issues/${number}`,
      node_id: `I_${number}`,
      pull_request: o.pull_request,
      comments: [],
    };
    this.issues.set(number, i);
    return i;
  }

  commit(message: string): string {
    const sha = (this.main.length + 1).toString(16).padStart(40, "a");
    this.main.push({ sha, message });
    return sha;
  }

  /** A force push: main keeps its first `keep` commits and gets new ones with these messages. */
  rewrite(keep: number, ...messages: string[]): string[] {
    this.main = this.main.slice(0, keep);
    return messages.map((message) => {
      const sha = `f${String(++this.rewritten).padStart(39, "0")}`;
      this.main.push({ sha, message });
      return sha;
    });
  }

  label(n: number): string[] {
    return this.issues.get(n)!.labels.map((l) => l.name);
  }

  last(n: number): string {
    const c = this.issues.get(n)!.comments;
    return c[c.length - 1]?.body ?? "";
  }

  private idx(sha: string) {
    return sha === "main" || sha === "master" ? this.main.length - 1 : this.main.findIndex((c) => c.sha === sha);
  }

  async handle(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const path = url.pathname;
    const method = req.method;
    this.auth.push(req.headers.get("authorization") ?? "");
    await new Promise((r) => setTimeout(r, 2)); // real latency lets concurrent requests interleave
    const code = this.fail?.(method, path);
    if (code instanceof Response) return code;
    if (code) return new Response("{}", { status: code });
    const ok = (b: unknown, status = 200) => Response.json(b, { status });
    const raw = method === "GET" ? "" : await req.text();
    const body = (raw ? JSON.parse(raw) : {}) as Record<string, any>;
    if (method !== "GET") this.writes.push(`${method} ${path}`);
    const page = Number(url.searchParams.get("page") ?? 1);
    const per = Number(url.searchParams.get("per_page") ?? 30);
    const paged = <X>(xs: X[]) => xs.slice((page - 1) * per, page * per);
    const view = (i: FIssue) => {
      const { comments, ...rest } = i;
      return rest;
    };
    let m: RegExpExecArray | null;
    const R = `/repos/${this.repo}`;
    const extra = this.extra?.(method, path, body, url);
    if (extra) return extra;

    if (path === "/graphql") {
      const q: string = body.query;
      if (q.includes("projectV2(number"))
        return ok({
          data: {
            user: {
              projectV2: {
                id: "P1",
                field: { id: "F1", options: ["Todo", "In progress", "Owner", "On hold", "Done"].map((name) => ({ id: `O:${name}`, name })) },
              },
            },
          },
        });
      if (q.includes("addProjectV2ItemById"))
        return ok({ data: { addProjectV2ItemById: { item: { id: `item:${body.variables.c}` } } } });
      if (q.includes("updateProjectV2ItemFieldValue")) {
        this.status.set(String(body.variables.i).slice(5), String(body.variables.o).slice(2));
        return ok({ data: { updateProjectV2ItemFieldValue: { projectV2Item: { id: "x" } } } });
      }
    }
    if (method === "GET" && path === R) return ok({ full_name: this.repo });
    if (method === "GET" && path === `${R}/issues`)
      return ok(paged([...this.issues.values()].filter((i) => i.state === url.searchParams.get("state")).map(view)));
    if (method === "POST" && path === `${R}/issues`) {
      const i = this.add({ number: this.issues.size + 1, title: body.title, body: body.body });
      i.labels = body.labels.map((name: string) => ({ name }));
      return ok(view(i), 201);
    }
    if ((m = new RegExp(`^${R}/issues/(\\d+)$`).exec(path))) {
      const i = this.issues.get(Number(m[1]));
      if (!i) return ok({ message: "Not Found" }, 404);
      if (method === "PATCH") {
        if (body.labels) i.labels = body.labels.map((name: string) => ({ name }));
        if (body.assignees) i.assignees = body.assignees.map((login: string) => ({ login }));
        for (const k of ["title", "body", "state", "state_reason"] as const) if (k in body) (i as any)[k] = body[k];
        if (body.state === "open") i.state_reason = null;
      }
      return ok(view(i));
    }
    if ((m = new RegExp(`^${R}/issues/(\\d+)/comments$`).exec(path))) {
      const i = this.issues.get(Number(m[1]))!;
      if (method === "POST") {
        const c = { id: this.nextComment++, body: body.body };
        i.comments.push(c);
        return ok(c, 201);
      }
      return ok(paged(i.comments));
    }
    if (path === `${R}/commits`) {
      if (this.refuseListing) return ok({ message: "fake: the listing refuses" }, 500);
      return ok(paged([...this.main].reverse().map((c) => ({ sha: c.sha, commit: { message: c.message } }))));
    }
    if (method === "GET" && (m = new RegExp(`^${R}/commits/(.+)$`).exec(path))) {
      const c = ["main", "master"].includes(m[1]) ? this.main.at(-1) : this.main.find((x) => x.sha === m![1]);
      if (!c) return this.main.length ? ok({ message: "No commit found for SHA" }, 422) : ok({ message: "Git Repository is empty." }, 409);
      return ok({ sha: c.sha, commit: { message: c.message } });
    }
    if (method === "GET" && path === `${R}/git/ref/heads/main`) return this.main.length ? ok({ object: { sha: this.main.at(-1)!.sha } }) : ok({ message: "Not Found" }, 404);
    if ((m = new RegExp(`^${R}/compare/(\\w+)\\.\\.\\.(\\w+)$`).exec(path))) {
      this.compares++;
      const [a, b] = [this.idx(m[1]), this.idx(m[2])];
      if (a < 0 || b < 0) return ok({ message: "Not Found" }, 404);
      if (a > b) return ok({ status: "behind" });
      const cs = this.main.slice(a + 1, b + 1);
      return ok({ status: a === b ? "identical" : "ahead", total_commits: cs.length, commits: cs.slice(0, 250).map((c) => ({ sha: c.sha, commit: { message: c.message } })) });
    }
    return ok({ message: `fake: no route ${method} ${path}` }, 501);
  }
}

export class FakeTelegram {
  calls: { method: string; params: Record<string, any>; id?: number; bot: string }[] = [];
  /** Results of methods that answer more than true (managed bots). */
  answers: Record<string, unknown> = {
    getManagedBotToken: "777:own-token",
    replaceManagedBotToken: "777:new-token",
    getManagedBotAccessSettings: { is_access_restricted: false },
    getMe: { id: 1, is_bot: true, first_name: "Flowee", username: "flowee_test_bot", has_topics_enabled: true },
  };
  down = false;
  /** Methods Telegram refuses, with its description. */
  refuse: Record<string, string> = {};
  /** The webhook URL per bot token. */
  hooks: Record<string, string> = {};
  /** Updates getUpdates hands out per bot token (polling); `conflict` answers 409 as when another consumer polls. */
  pending: Record<string, { update_id: number; [k: string]: unknown }[]> = {};
  conflict = false;
  private id = 100;

  of(method: string) {
    return this.calls.filter((c) => c.method === method).map((c) => c.params);
  }

  async handle(req: Request): Promise<Response> {
    const parts = new URL(req.url).pathname.split("/");
    const method = parts.pop()!;
    const bot = parts.pop()!.replace(/^bot/, "");
    const multipart = req.headers.get("content-type")?.startsWith("multipart/");
    const params = (multipart ? Object.fromEntries(await req.formData()) : await req.json()) as Record<string, any>;
    const call: { method: string; params: Record<string, any>; id?: number; bot: string } = { method, params, bot };
    this.calls.push(call);
    if (method === "setWebhook") this.hooks[bot] = params.url;
    if (this.down) return Response.json({ ok: false, description: "Bad Gateway" }, { status: 502 });
    if (method === "getUpdates") {
      if (this.conflict) return Response.json({ ok: false, error_code: 409, description: "Conflict: terminated by other getUpdates request; make sure that only one bot instance is running" }, { status: 409 });
      if (this.hooks[bot]) return Response.json({ ok: false, error_code: 409, description: "Conflict: can't use getUpdates method while webhook is active; use deleteWebhook to delete the webhook first" }, { status: 409 });
      const due = () => (this.pending[bot] ?? []).filter((u) => u.update_id >= (params.offset ?? 0));
      // a short long-poll: an empty answer after a few milliseconds
      if (!due().length) await new Promise((ok) => setTimeout(ok, 5));
      return Response.json({ ok: true, result: due() });
    }
    if (method === "deleteWebhook") delete this.hooks[bot];
    if (method in this.refuse) return Response.json({ ok: false, error_code: 400, description: this.refuse[method] }, { status: 400 });
    // Telegram edits only messages without reply_markup or with an inline keyboard
    const shown = this.chats.get(String(params.chat_id))?.get(Number(params.message_id));
    if (method === "editMessageText" && shown?.markup && !shown.markup.inline_keyboard)
      return Response.json({ ok: false, error_code: 400, description: "Bad Request: message can't be edited" }, { status: 400 });
    const result =
      method in this.answers
        ? this.answers[method]
        : method === "getWebhookInfo"
        ? { url: this.hooks[bot] ?? "" }
        : method === "getFile"
          ? { file_path: `files/${params.file_id}` }
          : method === "createForumTopic"
          ? { message_thread_id: ++this.id, name: params.name }
          : method.startsWith("send") || method === "editMessageText"
            ? { message_id: params.message_id ?? ++this.id }
            : true;
    if (result && typeof result === "object" && "message_id" in result) call.id = result.message_id as number;
    this.track(method, params, call.id);
    return Response.json({ ok: true, result });
  }

  /** What each chat shows now, by message id: the bot's messages as sent and edited, minus deleted ones. */
  chats = new Map<string, Map<number, { html?: string; text?: string; markup?: any; file?: string }>>();
  private track(method: string, p: Record<string, any>, id?: number) {
    const chat = String(p.chat_id);
    const c = this.chats.get(chat) ?? new Map();
    this.chats.set(chat, c);
    if (method === "deleteMessage") c.delete(Number(p.message_id));
    else if (method === "editMessageText" && c.has(Number(p.message_id))) Object.assign(c.get(Number(p.message_id)), { html: p.rich_message?.html, text: p.text });
    else if (method === "sendRichMessage" && id) c.set(id, { html: p.rich_message.html, markup: p.reply_markup });
    else if (method === "sendMessage" && id) c.set(id, { text: p.text, markup: p.reply_markup });
    else if (method === "sendDocument" && id) c.set(id, { file: (p.document as File).name });
  }
  /** The bot's messages a chat shows now, oldest first. */
  shown(chat: string) {
    return [...(this.chats.get(chat) ?? new Map()).entries()].map(([id, m]) => ({ id, ...m }));
  }

  /** The sent messages of a method with the id Telegram gave them. */
  sent(method: string) {
    return this.calls.filter((c) => c.method === method).map((c): Record<string, any> & { id: number } => ({ ...c.params, id: c.id as number }));
  }
}

/** rustypaste at paste.example: keeps what was uploaded, answers its link. */
export class FakePaste {
  uploads: { name: string; body: string; auth: string | null; expire: string | null }[] = [];
  fail = false;

  async handle(req: Request): Promise<Response> {
    if (this.fail) return new Response("unauthorized", { status: 401 });
    const file = (await req.formData()).get("file") as File;
    this.uploads.push({ name: file.name, body: await file.text(), auth: req.headers.get("authorization"), expire: req.headers.get("expire") });
    return new Response(`https://paste.example/${file.name}\n`);
  }
}

export function install() {
  const gh = new FakeGitHub();
  const gh2 = new FakeGitHub("acme/widget");
  const app = new FakeGitHub("acme/app");
  const lib = new FakeGitHub("acme/lib");
  const viewer = new FakeGitHub("acme/viewer");
  const deps = new FakeGitHub("acme/deps");
  const web = new FakeGitHub("acme/web");
  const api = new FakeGitHub("acme/api");
  const mixweb = new FakeGitHub("acme/mixweb");
  const relweb = new FakeGitHub("acme/relweb");
  const hk = new FakeGitHub("acme/hooks");
  const hk2 = new FakeGitHub("acme/hooks2");
  const alerts = new FakeGitHub("acme/alerts");
  const relmain = new FakeGitHub("acme/relmain");
  const branchy = new FakeGitHub("acme/branchy");
  const crew = new FakeGitHub("acme/crew");
  const squad = new FakeGitHub("acme/squad");
  const desk = new FakeGitHub("acme/desk");
  const team = new FakeGitHub("acme/team");
  const duo = new FakeGitHub("acme/duo");
  const fb = new FakeGitHub("acme/fb");
  const keyed = new FakeGitHub("acme/keyed");
  const keyed2 = new FakeGitHub("acme/keyed2");
  const strict = new FakeGitHub("acme/strict");
  const keyedpr = new FakeGitHub("acme/keyedpr");
  // depx and the extra repositories of its dependency tickets (features.dependencyTickets.repos)
  const depx = new FakeGitHub("acme/depx");
  const companion = new FakeGitHub("acme/companion");
  const sealed = new FakeGitHub("acme/sealed");
  const repos = [gh2, app, lib, viewer, deps, web, api, mixweb, relweb, hk, hk2, alerts, relmain, branchy, crew, squad, desk, team, duo, fb, keyed, keyed2, strict, keyedpr, depx, companion, sealed];
  // GitLab projects on gitlab.com (gl, and those of the mixed workspaces) and on a self-managed instance (glself)
  const gl = new FakeGitLab();
  const glmix = new FakeGitLab("acme/backend/api", 501);
  const glrel = new FakeGitLab("acme/backend/svc", 502);
  const glself = new FakeGitLab("team/tools/lib", 777);
  const glhk = new FakeGitLab("acme/backend/hooks", 503);
  const tg = new FakeTelegram();
  const paste = new FakePaste();
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init);
    const host = new URL(req.url).host;
    if (host === "api.github.com") return (repos.find((r) => r.owns(new URL(req.url).pathname)) ?? gh).handle(req);
    if (host === "gitlab.com") return ([glmix, glrel, glhk].find((r) => r.owns(new URL(req.url).pathname)) ?? gl).handle(req);
    if (host === "gitlab.example.com") return glself.handle(req);
    if (host === "assets.test") return new Response(new Uint8Array([137, 80, 78, 71]));
    if (host === "api.telegram.org" && new URL(req.url).pathname.startsWith("/file/"))
      return new Response(`bytes of ${new URL(req.url).pathname.split("/").pop()}`);
    if (host === "api.telegram.org") return tg.handle(req);
    if (host === "paste.example") return paste.handle(req);
    throw new Error(`unexpected fetch ${req.url}`);
  }) as typeof fetch;
  return { gh, gh2, app, lib, viewer, deps, web, api, mixweb, relweb, hk, hk2, alerts, relmain, branchy, crew, squad, desk, team, duo, fb, keyed, keyed2, strict, keyedpr, depx, companion, sealed, gl, glmix, glrel, glself, glhk, tg, paste };
}
