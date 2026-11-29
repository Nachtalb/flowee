// Who may do what in a managed instance (docs/managed.md, "Who may do what"): the rights table walked cell by cell
// through every way in: the chat's buttons (forged ones too), typed commands, a pasted or sent document, invites and
// claim links, the terminal's setup seat and workspace seat, and /admin with no, a wrong and the right token. An
// allowed cell shows the action happen; a refused one shows its sentence and leaves the stored documents, secrets,
// managers, keys and invites as they were. Then the edge cases, and the standalone mode, where none of it exists.
// Fakes only: the fake Telegram and GitHub of test/fake.ts.
import { env, runInDurableObject } from "cloudflare:test";
import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import worker from "../src/index";
import { ACTIONS, type Action, KINDS, type Kind, RIGHTS } from "../src/core/rights";
import type { Instance, Workspace } from "../src/runtime/cloudflare/worker";
import managedDoc from "../docs/managed.md?raw";
import type { FakeGitHub, FakeTelegram } from "./fake";
import { setup } from "./helpers";
import { Scripted } from "./tui-client";

const D = (s: string) => createHash("sha256").update(s).digest("hex");
const CFG = {
  flowee: 1,
  instance: {
    bot: { token: "TELEGRAM_BOT_TOKEN", webhookSecret: "TG_WEBHOOK_SECRET", username: "FloweeTestBot" },
    publicUrl: "https://flowee.test",
    owner: "100",
    creators: ["201"],
    limits: { workspacesPerUser: 2 },
    tui: { people: [{ id: "boss", name: "Boss", role: "manager", key: D("tui-boss") }, { id: "guest", name: "Guest", key: D("tui-guest") }] },
  },
  workspaces: [],
};
const menv = () => ({ ...env, FLOWEE_MODE: "managed", FLOWEE_CONFIG: JSON.stringify(CFG), FLOWEE_ADMIN_TOKEN: "admin-test" }) as typeof env;
const fetcher = async (req: Request) => worker.fetch(req, menv());
const standalone = async (req: Request) => worker.fetch(req, env);
const TOKEN = `github_pat_${"a".repeat(40)}`;
const CARD = "### For the owner\nKind: question\nQuestion: Blue or green?";

/** The workspace every cell runs on: set up by 777, managed by 300, its inbox 400's, Ann and Ben in its terminal. */
const APP = {
  flowee: 1,
  id: "app",
  flow: { preset: "trunk" },
  tracker: { type: "github", repos: ["acme/app"], token: "W_APP_TRACKER" },
  roles: [{ instance: "board", role: "board", secret: "W_APP_BOARD" }],
  agents: { key: "W_APP_KEY" },
  owners: [{ name: "Ida", chat: "400" }],
  managers: ["300"],
  chat: { type: "telegram", token: "TELEGRAM_BOT_TOKEN", webhookSecret: "TG_WEBHOOK_SECRET", chatId: "400" },
  tui: { people: [{ id: "ann", name: "Ann", role: "manager", key: D("tui-ann") }, { id: "ben", name: "Ben", key: D("tui-ben") }] },
};
/** A new workspace, for the ways to create one. */
const LIB = { flowee: 1, id: "lib", flow: { preset: "trunk" }, tracker: { type: "github", repos: ["acme/lib"], token: "W_LIB_TRACKER" }, agents: { key: "W_LIB_KEY" }, owners: [{ name: "Lee" }] };

let app: FakeGitHub;
let tg: FakeTelegram;
let uid = 700000;
const files: Record<string, string> = {};
const inst = () => env.INSTANCE.get(env.INSTANCE.idFromName("instance"));

beforeEach(async () => {
  ({ app, tg } = setup());
  const fake = globalThis.fetch;
  globalThis.fetch = (async (i: RequestInfo | URL, init?: RequestInit) => {
    const u = new URL(new Request(i, init).url);
    const name = u.pathname.split("/").pop() ?? "";
    if (u.pathname.startsWith("/file/") && name in files) return new Response(files[name]);
    return fake(i, init);
  }) as typeof fetch;
  await runInDurableObject(inst(), (o: Instance) => {
    for (const t of ["vault", "sessions", "updates", "kv", "pending"]) o.host.store.exec(`DELETE FROM ${t}`);
    o.host.store.exec("DROP TABLE IF EXISTS workspaces");
    // the terminal's conversations (p_<key>_…); LIKE would take `pending` too
    for (const r of o.host.store.rows<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name GLOB 'p_*'")) o.host.store.exec(`DROP TABLE ${r.name}`);
    Object.assign(o.host, { reg: undefined, plain: undefined });
  });
  // the workspace's own store (its inbox, answers, terminal conversation) starts empty too
  await runInDurableObject(env.WORKSPACE.get(env.WORKSPACE.idFromName("app")), (o: Workspace) => o.host.wipe());
});

// ---- the ways in ----

const post = (path: string, body: unknown, e = menv()) =>
  worker.fetch(new Request(`https://flowee.test${path}`, { method: "POST", headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": "hook-test" }, body: JSON.stringify(body) }), e);
const msg = (from: number, text: string | undefined, chat: Record<string, unknown> = { id: from, type: "private" }, extra: Record<string, unknown> = {}) => ({
  update_id: ++uid,
  message: { message_id: uid, from: { id: from, is_bot: false, first_name: `U${from}` }, chat, date: 1, ...(text === undefined ? {} : { text }), ...extra },
});
const dm = (from: number, text: string, e = menv()) => post("/telegram", msg(from, text), e);
const living = (chat: number | string) => tg.shown(String(chat)).filter((m) => m.html?.includes('<tg-button type="callback_data"')).at(-1);
const screen = (chat: number | string) => (living(chat)?.html ?? "") as string;
const tap = (from: number, data: string, message = living(from)?.id ?? 1, e = menv()) =>
  post("/telegram", { update_id: ++uid, callback_query: { id: `q${uid}`, from: { id: from }, data, message: { message_id: message, chat: { id: from } } } }, e);
const toast = () => (tg.of("answerCallbackQuery").at(-1)?.text ?? "") as string;
async function sendFile(from: number, name: string, text: string) {
  files[`f${uid}`] = text;
  return post("/telegram", msg(from, undefined, undefined, { document: { file_id: `f${uid}`, file_name: name, file_size: text.length } }));
}
async function admin(method: string, path: string, body?: unknown, token = "admin-test") {
  const r = await fetcher(
    new Request(`https://flowee.test${path}`, { method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) }),
  );
  return { status: r.status, body: (await r.json()) as Record<string, any> };
}
const doc = async (id = "app") => (await admin("GET", `/admin/workspaces/${id}`)).body;
const managers = async () => ((await doc()).workspace?.managers ?? []) as string[];
const people = async () => (((await doc()).workspace?.tui?.people ?? []) as { id: string }[]).map((p) => p.id);

/** The instance's setup seat for a key: the conversation, or the sentence that refused it. */
async function seat(key: string) {
  const c = new Scripted(key, "@instance", "x", fetcher);
  const r = await c.sync({ text: { text: "/start" } });
  return { c, refused: r.status === 200 ? undefined : String(r.body.message) };
}
const press = (c: Scripted, data: string) => c.sync({ press: { data, message: c.c.focus()?.id } });
/** Presses in the setup seat one after the other; the screen after them, or the seat's refusal. */
async function tuiPress(key: string, ...datas: string[]) {
  const { c, refused } = await seat(key);
  if (refused) return { c, said: refused };
  for (const d of datas) await press(c, d);
  return { c, said: c.screen() };
}
/** Goes on through an opened import or change to its end: the token where asked, then the confirm. */
async function finish(from: number) {
  for (let i = 0; i < 4; i++) {
    const s = screen(from);
    if (s.includes('data="w:confirm"')) return void (await tap(from, "w:confirm"));
    if (/token/i.test(s) && !s.includes("⚠️")) await dm(from, TOKEN);
    else return;
  }
}
async function tuiFinish(c: Scripted) {
  for (let i = 0; i < 4; i++) {
    const confirm = c.find(/Create the workspace|Save|Import/);
    if (confirm?.b.data === "w:confirm") return void (await press(c, "w:confirm"));
    if (/token/i.test(c.screen())) await c.sync({ text: { text: TOKEN } });
    else return;
  }
}

/** The world every cell starts from: the workspace `app`, its secrets, 777 as the one who set it up. */
async function world() {
  expect((await admin("PUT", "/admin/workspaces/app", APP)).status).toBe(200);
  await admin("PUT", "/admin/workspaces/app/secrets", { W_APP_TRACKER: "gh-app", W_APP_BOARD: "app-board", W_APP_KEY: "app-key" });
  await runInDurableObject(inst(), (o: Instance) => void o.host.store.exec("UPDATE workspaces SET owner = '777' WHERE id = 'app'"));
}
/** What a refusal must leave as it was: documents (managers, terminal keys), owners, pauses, secrets, invites. */
const state = (invites = true) =>
  runInDurableObject(inst(), (o: Instance) =>
    JSON.stringify(
      ["SELECT id, doc, owner, paused FROM workspaces ORDER BY id", "SELECT name, sealed FROM vault ORDER BY name", ...(invites ? ["SELECT k, v FROM kv WHERE k LIKE 'invite:%' ORDER BY k"] : [])].map((q) => o.host.store.rows(q)),
    ),
  );

const MENU_NO = "Only the people who manage <code>app</code> can change it; ask the one who set it up.";
const TUI_MENU_NO = "Only the people who manage app can change it; ask the one who set it up.";
const SETUP_NO = "Only the people this instance allows may set up workspaces; ask its owner.";
const SEAT_NO = "Your key does not open the setup of this instance.";
const KEY_NO = "Unknown or missing key.";
const TOKEN_NO = "Unknown or missing token.";
const NO_PATH = "No such endpoint.";
const IMPORT_NO = "belongs to someone else; choose another id.";
const TUI = [TUI_MENU_NO, SEAT_NO, KEY_NO];
const ADMIN = [TOKEN_NO, NO_PATH];

// ---- the table ----

/** Today's rights, written out: the module, docs/managed.md and the walk below must all say exactly this. */
const EXPECTED: Record<Action, Kind[]> = {
  setup: ["owner", "creator", "admin"],
  seat: ["termManager", "termMember"],
  open: ["setUp", "manager", "termManager"],
  configure: ["setUp", "manager", "termManager", "admin"],
  secrets: ["setUp", "manager", "termManager", "admin"],
  pause: ["setUp", "manager", "termManager"],
  delete: ["setUp", "manager", "termManager", "admin"],
  export: ["setUp", "manager", "termManager", "admin"],
  import: ["setUp", "manager", "termManager", "admin"],
  managers: ["setUp", "manager", "termManager", "admin"],
  addManager: ["setUp", "manager", "termManager", "admin"],
  removeManager: ["setUp", "manager", "termManager", "admin"],
  people: ["setUp", "manager", "termManager", "admin"],
  redeem: ["anyone"],
  answer: ["inbox", "termManager", "termMember"],
};
const ROW: Record<Action, string> = {
  setup: "Set up a workspace",
  seat: "Open the terminal's setup seat",
  open: "Open its menu",
  configure: "Change its configuration, agents, bot access",
  secrets: "New project key, agent secret, bot token, webhook secret",
  pause: "Pause or resume it",
  delete: "Delete it",
  export: "Export it",
  import: "Import a document over it",
  managers: "See its managers",
  addManager: "Add a manager (an invite)",
  removeManager: "Remove a manager",
  people: "Add or remove terminal people (keys)",
  redeem: "Redeem an invite",
  answer: "Answer its inbox",
};

/**
 * One person per column (two where a kind means something else for the setup seat): their kinds on the instance
 * (`setup`, `seat`) and on `app`. Everyone in the chat or the terminal is also `anyone`; a token is not a person.
 */
type Person = { name: string; tg?: number; key?: string; token?: string; inst: Kind[]; ws: Kind[] };
const PEOPLE: Person[] = [
  { name: "the instance's owner", tg: 100, inst: ["owner"], ws: [] },
  { name: "a listed creator", tg: 201, inst: ["creator"], ws: [] },
  { name: "a creator in the terminal", key: "tui-boss", inst: ["creator", "termManager"], ws: [] },
  { name: "the one who set it up", tg: 777, inst: [], ws: ["setUp"] },
  { name: "a manager", tg: 300, inst: [], ws: ["manager"] },
  { name: "a terminal manager", key: "tui-ann", inst: ["termManager"], ws: ["termManager"] },
  { name: "a terminal member", key: "tui-ben", inst: [], ws: ["termMember"] },
  { name: "a terminal member of the instance", key: "tui-guest", inst: ["termMember"], ws: [] },
  { name: "an inbox owner who manages nothing", tg: 400, inst: [], ws: ["inbox"] },
  { name: "anyone else", tg: 999, inst: [], ws: [] },
  { name: "an unknown key", key: "tui-nobody", inst: [], ws: [] },
  { name: "the admin token", token: "admin-test", inst: ["admin"], ws: ["admin"] },
  { name: "no token", token: "", inst: [], ws: [] },
  { name: "a wrong token", token: "admin-wrong", inst: [], ws: [] },
];
const via = (p: Person) => (p.tg ? "chat" : p.key ? "terminal" : "admin");
const allowed = (p: Person, a: Action) => [...(a === "setup" || a === "seat" ? p.inst : p.ws), ...(p.token === undefined ? (["anyone"] as Kind[]) : [])].some((k) => EXPECTED[a].includes(k));

type Out = { ok: boolean; said: string };
type Entry = { name: string; via: "chat" | "terminal" | "admin"; no: string[]; prep?: () => Promise<void>; run: (p: Person) => Promise<Out> };

/** Menu buttons pressed in the chat after /start, up to a refusal (forged where the screen has no such button). */
const chatButton = (name: string, datas: string[], done: (p: Person) => Promise<boolean>, no = [MENU_NO]): Entry => ({
  name,
  via: "chat",
  no,
  async run(p) {
    const u = p.tg as number;
    await dm(u, "/start");
    for (const d of datas) if ((await tap(u, d), no.some((n) => screen(u).includes(n)))) break;
    return { ok: await done(p), said: screen(u) };
  },
});
const termButton = (name: string, datas: string[], done: (p: Person, c: Scripted) => Promise<boolean>): Entry => ({
  name,
  via: "terminal",
  no: TUI,
  async run(p) {
    const { c, refused } = await seat(p.key as string);
    if (refused) return { ok: false, said: refused };
    for (const d of datas) if ((await press(c, d), TUI.some((n) => c.screen().includes(n)))) break;
    return { ok: await done(p, c), said: c.screen() };
  },
});
const adminCall = (name: string, method: string, path: string, body: () => Promise<unknown> | unknown, done: (r: { status: number; body: any }) => Promise<boolean> | boolean): Entry => ({
  name,
  via: "admin",
  no: ADMIN,
  async run(p) {
    const r = await admin(method, path, await body(), p.token);
    return { ok: r.status === 200 && (await done(r)), said: String(r.body.message ?? "") };
  },
});
const noPath = (path: string): Entry => adminCall(`/admin has no path (${path})`, "POST", path, () => ({}), () => true);
const current = async () => (await doc()).workspace;
const paused = async () => (await doc()).paused === true;
const gone = async () => (await admin("GET", "/admin/workspaces/app")).status === 404;
const fileTo = (chat: number, name: string) => tg.of("sendDocument").some((d) => d.chat_id === String(chat) && (d.document as File).name === name);
let invite = "";
let card = { id: 0, thread: 0 };

const ENTRIES: Record<Action, Entry[]> = {
  setup: [
    { name: "typed /setup", via: "chat", no: [SETUP_NO], run: async (p) => (await dm(p.tg as number, "/setup"), { ok: screen(p.tg as number).includes("Step 1 of"), said: screen(p.tg as number) }) },
    chatButton("🚀 Set up a workspace (w:new)", ["w:new"], async (p) => screen(p.tg as number).includes("Step 1 of"), [SETUP_NO]),
    {
      name: "a pasted document of a new workspace",
      via: "chat",
      no: [SETUP_NO],
      async run(p) {
        const u = p.tg as number;
        await dm(u, "/start");
        await tap(u, "m:import");
        await dm(u, JSON.stringify(LIB));
        const said = screen(u);
        await finish(u);
        return { ok: (await doc("lib")).owner === String(u), said };
      },
    },
    {
      name: "a claim link (/start c_…)",
      via: "chat",
      no: [SETUP_NO],
      async run(p) {
        const r = await fetcher(new Request("https://flowee.test/pending", { method: "POST", headers: { "cf-connecting-ip": `10.0.${uid % 250}.${p.tg! % 250}` }, body: JSON.stringify({ workspace: LIB }) }));
        const code = ((await r.json()) as { link: string }).link.split("=")[1];
        await dm(p.tg as number, `/start ${code}`);
        return { ok: screen(p.tg as number).includes("An agent prepared <code>lib</code>"), said: screen(p.tg as number) };
      },
    },
    {
      name: "typed /setup in the terminal",
      via: "terminal",
      no: [SETUP_NO, SEAT_NO, KEY_NO],
      async run(p) {
        const { c, refused } = await seat(p.key as string);
        if (refused) return { ok: false, said: refused };
        await c.sync({ text: { text: "/setup" } });
        return { ok: c.screen().includes("Step 1 of"), said: c.screen() };
      },
    },
    {
      name: "a document of a new workspace sent in the terminal",
      via: "terminal",
      no: [SETUP_NO, SEAT_NO, KEY_NO],
      async run(p) {
        const { c, refused } = await seat(p.key as string);
        if (refused) return { ok: false, said: refused };
        await c.sync({ file: { name: "lib.flowee.json", data: btoa(JSON.stringify(LIB)) } });
        const said = c.screen();
        await tuiFinish(c);
        return { ok: (await admin("GET", "/admin/workspaces/lib")).status === 200, said };
      },
    },
    adminCall("PUT /admin/workspaces/lib", "PUT", "/admin/workspaces/lib", () => LIB, (r) => r.body.created === true),
  ],
  seat: [
    {
      name: "the terminal's setup seat",
      via: "terminal",
      no: [SEAT_NO, KEY_NO],
      async run(p) {
        const me = await new Scripted(p.key as string, "@instance", "x", fetcher).me();
        const { refused } = await seat(p.key as string);
        const listed = me.status === 200 && me.body.workspaces.some((w: { id: string }) => w.id === "@instance");
        return { ok: !refused && listed, said: refused ?? "" };
      },
    },
    {
      name: "the admin token as a terminal key",
      via: "admin",
      no: [KEY_NO],
      async run(p) {
        const r = await new Scripted(p.token as string, "@instance", "x", fetcher).sync();
        return { ok: r.status === 200, said: String(r.body.message ?? "") };
      },
    },
  ],
  open: [
    chatButton("📂 Open (m:ws:app)", ["m:ws:app"], async (p) => screen(p.tg as number).includes("<p>📂 <b><code>app</code></b> · ▶ running</p>")),
    {
      name: "typed /workspaces",
      via: "chat",
      no: ["You have none yet."],
      run: async (p) => (await dm(p.tg as number, "/workspaces"), { ok: screen(p.tg as number).includes('data="m:ws:app"'), said: screen(p.tg as number) }),
    },
    termButton("📂 Open in the terminal", ["m:ws:app"], async (_, c) => c.screen().includes("📂 app · ▶ running")),
    {
      name: "typed /workspaces in the terminal",
      via: "terminal",
      no: ["You have none yet.", SEAT_NO, KEY_NO],
      async run(p) {
        const { c, refused } = await seat(p.key as string);
        if (refused) return { ok: false, said: refused };
        await c.sync({ text: { text: "/workspaces" } });
        return { ok: c.find("Open")?.b.data === "m:ws:app", said: c.screen() };
      },
    },
    noPath("/admin/workspaces/app/menu"),
  ],
  configure: [
    chatButton("✏️ Change the way of working", ["m:edit:app:flow", "w:next:feature", "w:next"], async () => (await current()).flow.preset === "pr-release"),
    termButton("✏️ Change the way of working in the terminal", ["m:edit:app:flow", "w:next:feature", "w:next"], async () => (await current()).flow.preset === "pr-release"),
    adminCall("PUT /admin/workspaces/app (changed)", "PUT", "/admin/workspaces/app", async () => ({ ...(await current()), flow: { preset: "pr-release" } }), async () => (await current()).flow.preset === "pr-release"),
  ],
  secrets: [
    chatButton("🗝 New project key", ["m:key:app:yes"], async () => toast() === "🗝 New key below"),
    termButton("🗝 New project key in the terminal", ["m:key:app:yes"], async (_, c) => c.c.files.some((f) => f.file?.name.endsWith("-key.txt"))),
    adminCall("POST /admin/workspaces/app/key", "POST", "/admin/workspaces/app/key", () => ({}), (r) => typeof r.body.key === "string"),
    adminCall("PUT /admin/workspaces/app/secrets", "PUT", "/admin/workspaces/app/secrets", () => ({ W_APP_TRACKER: "gh-new" }), (r) => r.body.stored?.[0] === "W_APP_TRACKER"),
  ],
  pause: [
    chatButton("⏸ Pause", ["m:pause:app"], paused),
    termButton("⏸ Pause in the terminal", ["m:pause:app"], paused),
    noPath("/admin/workspaces/app/pause"),
  ],
  delete: [
    chatButton("🗑 Delete", ["m:del:app:yes"], gone),
    termButton("🗑 Delete in the terminal", ["m:del:app:yes"], gone),
    adminCall("DELETE /admin/workspaces/app", "DELETE", "/admin/workspaces/app", () => undefined, gone),
  ],
  export: [
    chatButton("📤 Export", ["m:exp:app"], async (p) => fileTo(p.tg as number, "app.flowee.json")),
    {
      name: "📤 Export all",
      via: "chat",
      no: ["You have none yet."],
      async run(p) {
        await dm(p.tg as number, "/start");
        await tap(p.tg as number, "m:exportall");
        const f = tg.of("sendDocument").find((d) => d.chat_id === String(p.tg) && (d.document as File).name === "flowee.json");
        return { ok: !!f && (await (f.document as File).text()).includes('"id": "app"'), said: screen(p.tg as number) };
      },
    },
    termButton("📤 Export in the terminal", ["m:exp:app"], async (_, c) => c.c.files.some((f) => f.file?.name === "app.flowee.json")),
    adminCall("GET /admin/workspaces/app", "GET", "/admin/workspaces/app", () => undefined, (r) => r.body.workspace?.id === "app"),
  ],
  import: [
    {
      name: "a pasted document after 📥 Import",
      via: "chat",
      no: [IMPORT_NO],
      async run(p) {
        const u = p.tg as number;
        const d = { ...(await current()), name: "Renamed" };
        await dm(u, "/start");
        await tap(u, "m:import");
        await dm(u, JSON.stringify(d));
        const said = screen(u);
        await finish(u);
        return { ok: (await current())?.name === "Renamed", said };
      },
    },
    {
      name: "a sent .json file",
      via: "chat",
      no: [IMPORT_NO],
      async run(p) {
        const u = p.tg as number;
        await dm(u, "/start");
        await sendFile(u, "app.flowee.json", JSON.stringify({ ...(await current()), name: "Renamed" }));
        const said = screen(u);
        await finish(u);
        return { ok: (await current())?.name === "Renamed", said };
      },
    },
    {
      name: "a document sent in the terminal",
      via: "terminal",
      no: [IMPORT_NO, SEAT_NO, KEY_NO],
      async run(p) {
        const { c, refused } = await seat(p.key as string);
        if (refused) return { ok: false, said: refused };
        await c.sync({ file: { name: "app.flowee.json", data: btoa(JSON.stringify({ ...(await current()), name: "Renamed" })) } });
        const said = c.screen();
        await tuiFinish(c);
        return { ok: (await current())?.name === "Renamed", said };
      },
    },
    adminCall("PUT /admin/workspaces/app", "PUT", "/admin/workspaces/app", async () => ({ ...(await current()), name: "Renamed" }), async () => (await current()).name === "Renamed"),
  ],
  managers: [
    chatButton("🧑‍💼 Managers (m:mg:app)", ["m:mg:app"], async (p) => screen(p.tg as number).includes("Who manages <code>app</code>")),
    termButton("🧑‍💼 Managers in the terminal (forged: no such button there)", ["m:mg:app"], async (_, c) => c.screen().includes("Who manages app")),
    adminCall("GET /admin/workspaces/app: its managers", "GET", "/admin/workspaces/app", () => undefined, (r) => r.body.workspace?.managers?.[0] === "300"),
  ],
  addManager: [
    chatButton("➕ Add a manager, then the invite opened", ["m:mgadd:app"], async (p) => {
      const code = /start=(i_[0-9a-f]{32})/.exec(screen(p.tg as number))?.[1];
      if (code) await dm(555, `/start ${code}`);
      return (await managers()).includes("555");
    }),
    termButton("➕ Add a manager in the terminal (forged), then the invite opened", ["m:mgadd:app"], async (_, c) => {
      const code = /start=(i_[0-9a-f]{32})/.exec(c.screen())?.[1];
      if (code) await dm(555, `/start ${code}`);
      return (await managers()).includes("555");
    }),
    adminCall("PUT /admin/workspaces/app (a manager more)", "PUT", "/admin/workspaces/app", async () => ({ ...(await current()), managers: ["300", "555"] }), async () => (await managers()).includes("555")),
  ],
  removeManager: [
    chatButton("➖ Remove a manager (m:mgrm:app:300:yes)", ["m:mgrm:app:300:yes"], async () => !(await managers()).includes("300")),
    termButton("➖ Remove a manager in the terminal", ["m:mgrm:app:300:yes"], async () => !(await managers()).includes("300")),
    adminCall("PUT /admin/workspaces/app (no managers)", "PUT", "/admin/workspaces/app", async () => ({ ...(await current()), managers: undefined }), async () => !(await managers()).includes("300")),
  ],
  people: [
    chatButton("👥 People: ➕ Member", ["m:ppladd:app:member"], async () => (await people()).length === 3),
    chatButton("👥 People: ➖ Remove Ben", ["m:pplrm:app:ben:yes"], async () => !(await people()).includes("ben")),
    termButton("👥 People: ➕ Member in the terminal", ["m:ppladd:app:member"], async () => (await people()).length === 3),
    termButton("👥 People: ➖ Remove Ben in the terminal", ["m:pplrm:app:ben:yes"], async () => !(await people()).includes("ben")),
    adminCall("POST /admin/workspaces/app/people", "POST", "/admin/workspaces/app/people", () => ({ name: "Zoe" }), async () => (await people()).length === 3),
    adminCall("DELETE /admin/workspaces/app/people/ben", "DELETE", "/admin/workspaces/app/people/ben", () => undefined, async () => !(await people()).includes("ben")),
  ],
  redeem: [
    {
      name: "/start i_… of an invite the one who set it up made",
      via: "chat",
      no: [],
      async prep() {
        await dm(777, "/start");
        await tap(777, "m:mgadd:app");
        invite = /start=(i_[0-9a-f]{32})/.exec(screen(777))?.[1] as string;
      },
      async run(p) {
        await dm(p.tg as number, `/start ${invite}`);
        const s = screen(p.tg as number);
        const now = s.includes("You manage <code>app</code> now") && (await managers()).includes(String(p.tg));
        return { ok: now || s.includes("You already manage <code>app</code>"), said: s };
      },
    },
    noPath("/admin/invites"),
  ],
  answer: [
    {
      name: "a reply to a card, in the inbox's thread or from one's own chat",
      via: "chat",
      no: ["Welcome to Flowee", "(silence)"],
      async prep() {
        app.add({ number: 1, state_label: "board review" });
        const r = await fetcher(new Request("https://flowee.test/v1/escalate", { method: "POST", headers: { authorization: "Bearer app-board", "content-type": "application/json" }, body: JSON.stringify({ n: 1, comment: CARD }) }));
        expect(((await r.json()) as { telegram: string }).telegram).toBe("sent");
        const sent = tg.sent("sendRichMessage").at(-1) as { id: number; message_thread_id: number };
        card = { id: sent.id, thread: sent.message_thread_id };
      },
      async run(p) {
        // a private chat is its user's own: anyone else replies to the card from theirs
        const u = p.tg as number;
        await post("/telegram", msg(u, "Green.", { id: u, type: "private" }, { message_thread_id: card.thread, reply_to_message: { message_id: card.id, from: { id: 999 } } }));
        const ok = app.last(1).includes("Green.");
        return { ok, said: screen(u) || "(silence)" };
      },
    },
    {
      name: "an answer in the workspace's terminal seat",
      via: "terminal",
      no: ["Your key does not open the workspace 'app'.", KEY_NO],
      async prep() {
        app.add({ number: 1, state_label: "board review" });
        await fetcher(new Request("https://flowee.test/v1/escalate", { method: "POST", headers: { authorization: "Bearer app-board", "content-type": "application/json" }, body: JSON.stringify({ n: 1, comment: CARD }) }));
      },
      async run(p) {
        const c = new Scripted(p.key as string, "app", "x", fetcher);
        const r = await c.sync();
        if (r.status !== 200) return { ok: false, said: String(r.body.message) };
        await c.type("/start");
        await c.type("Green.");
        // the answer is posted when the card is left
        await c.press("▶ Next");
        return { ok: app.last(1).includes("Green."), said: "" };
      },
    },
    {
      name: "the admin token at the workspace's terminal seat",
      via: "admin",
      no: [KEY_NO],
      async run(p) {
        const r = await new Scripted(p.token as string, "app", "x", fetcher).sync();
        return { ok: r.status === 200, said: String(r.body.message ?? "") };
      },
    },
  ],
};

describe("the rights table", () => {
  it("is the one the module holds", () => {
    expect(Object.fromEntries(ACTIONS.map((a) => [a, [...RIGHTS[a]].sort()]))).toEqual(Object.fromEntries(ACTIONS.map((a) => [a, [...EXPECTED[a]].sort()])));
  });

  it("is the one docs/managed.md shows, row by row", () => {
    const section = managedDoc.split("## Who may do what")[1].split("\n## ")[0];
    const rows = section.split("\n").filter((l) => l.startsWith("| ") && !l.startsWith("| Action"));
    expect(rows.map((l) => l.split("|")[1].trim())).toEqual(ACTIONS.map((a) => ROW[a]));
    for (const [i, a] of ACTIONS.entries()) {
      const cells = rows[i].split("|").slice(2, -1).map((c) => c.trim());
      expect(KINDS.filter((_, j) => cells[j] === "✓"), a).toEqual(KINDS.filter((k) => EXPECTED[a].includes(k)));
    }
  });

  it("has a person for every kind and a way in for every action", () => {
    for (const k of KINDS) expect(PEOPLE.some((p) => p.inst.includes(k) || p.ws.includes(k) || (k === "anyone" && p.tg === 999)), k).toBe(true);
    for (const a of ACTIONS) expect(ENTRIES[a].length, a).toBeGreaterThan(0);
  });
});

describe("every cell through every way in", () => {
  for (const a of ACTIONS)
    for (const e of ENTRIES[a])
      for (const p of PEOPLE.filter((x) => via(x) === e.via)) {
        const want = allowed(p, a);
        it(`${a} · ${e.name} · ${p.name}: ${want ? "allowed" : "refused"}`, async () => {
          await world();
          await e.prep?.();
          const before = await state();
          const out = await e.run(p);
          if (want) return void expect(out.ok, out.said).toBe(true);
          expect(out.ok, out.said).toBe(false);
          expect(e.no.some((n) => out.said.includes(n)), out.said).toBe(true);
          expect(await state()).toBe(before);
        });
      }
});

describe("edge cases", () => {
  it("nobody removes the one who set it up; the last manager may go, themself too; their next press, on a stale button, is refused", async () => {
    await world();
    const before = await state();
    await dm(300, "/workspaces");
    await tap(300, "m:ws:app");
    await tap(300, "m:mg:app");
    expect(screen(300)).not.toContain("m:mgrm:app:777");
    expect(screen(300)).toContain('data="m:mgrm:app:300"');
    await tap(300, "m:mgrm:app:777:yes");
    expect(screen(300)).toContain("<p>⚠️ The one who set <code>app</code> up always manages it.</p>");
    const { said } = await tuiPress("tui-ann", "m:mgrm:app:777:yes");
    expect(said).toContain("The one who set app up always manages it.");
    expect(await state()).toBe(before);
    // 300 is the last manager and removes themself; the menu's message still has its buttons
    await tap(300, "m:ws:app");
    const stale = living(300)?.id as number;
    await tap(300, "m:mgrm:app:300:yes");
    expect(screen(300)).toContain("<p>➖ U300 no longer manages <code>app</code>.</p>");
    expect((await doc()).workspace.managers).toBeUndefined();
    const after = await state();
    await tap(300, "m:pause:app", stale);
    expect(screen(300)).toContain(MENU_NO);
    await tap(300, "m:mg:app", stale);
    expect(screen(300)).toContain(MENU_NO);
    expect(await state()).toBe(after);
    // the one who set it up still manages it
    await dm(777, "/start");
    await tap(777, "m:ws:app");
    expect(screen(777)).toContain("<p>📂 <b><code>app</code></b> · ▶ running</p>");
  });

  it("an invite: the one who set it up and a manager leave it unused, a terminal manager cannot redeem it there; used and expired ones are refused", async () => {
    await world();
    await dm(777, "/start");
    await tap(777, "m:mgadd:app");
    const code = /start=(i_[0-9a-f]{32})/.exec(screen(777))?.[1] as string;
    const ALREADY = "<p>🧑‍💼 <b>You already manage <code>app</code></b></p>";
    const before = await state();
    await dm(777, `/start ${code}`);
    expect(screen(777)).toContain(ALREADY);
    await dm(300, `/start ${code}`);
    expect(screen(300)).toContain(ALREADY);
    // a terminal-only manager: an invite makes a chat user a manager; in the terminal it is no command
    const { c } = await seat("tui-ann");
    await c.sync({ text: { text: `/start ${code}` } });
    expect(c.screen()).not.toContain("You manage");
    expect(await state()).toBe(before);
    // it still works once, for someone new
    await dm(555, `/start ${code}`);
    expect(screen(555)).toContain("<p>🧑‍💼 <b>You manage <code>app</code> now</b></p>");
    expect(await managers()).toEqual(["300", "555"]);
    const REFUSED = "<p>This invite is used up or expired; ask a manager of the workspace for a new one.</p>";
    const used = await state();
    await dm(556, `/start ${code}`);
    expect(screen(556)).toContain(REFUSED);
    expect(await state()).toBe(used);
    await tap(777, "m:mgadd:app");
    const old = /start=(i_[0-9a-f]{32})/.exec(screen(777))?.[1] as string;
    await runInDurableObject(inst(), (o: Instance) => void o.host.store.exec("UPDATE kv SET v = json_set(v, '$.ts', ?) WHERE k LIKE 'invite:%'", Date.now() - 24 * 3600e3 - 1));
    // an expired invite is refused (and dropped): the workspaces and secrets stay as they were
    const expired = await state(false);
    await dm(557, `/start ${old}`);
    expect(screen(557)).toContain(REFUSED);
    expect(await state(false)).toBe(expired);
    expect(await managers()).toEqual(["300", "555"]);
  });

  it("two workspaces: someone who manages one is refused on the other, by its button and by a callback carrying its id", async () => {
    await world();
    expect((await admin("PUT", "/admin/workspaces/lib", { ...LIB, managers: ["301"] })).status).toBe(200);
    const before = await state();
    await dm(300, "/workspaces");
    expect(screen(300)).toContain('data="m:ws:app"');
    expect(screen(300)).not.toContain("m:ws:lib");
    for (const data of ["m:ws:lib", "m:pause:lib", "m:exp:lib", "m:del:lib:yes", "m:mg:lib", "m:mgadd:lib", "m:key:lib:yes"]) {
      await tap(300, data);
      expect(screen(300), data).toContain("Only the people who manage <code>lib</code> can change it; ask the one who set it up.");
    }
    expect(fileTo(300, "lib.flowee.json")).toBe(false);
    await dm(301, "/workspaces");
    expect(screen(301)).toContain('data="m:ws:lib"');
    expect(screen(301)).not.toContain("m:ws:app");
    await tap(301, "m:pause:app");
    expect(screen(301)).toContain(MENU_NO);
    const { said } = await tuiPress("tui-ann", "m:pause:lib");
    expect(said).toContain("Only the people who manage lib can change it; ask the one who set it up.");
    await tap(300, "m:ws:nope");
    expect(screen(300)).toContain("<p>⚠️ <b>Workspace not found</b></p>");
    expect(await state()).toBe(before);
  });

  it("a creator at instance.limits.workspacesPerUser is refused by every way to create one, and still changes their own", async () => {
    await world();
    for (const id of ["x1", "x2"]) expect((await admin("PUT", `/admin/workspaces/${id}`, { ...LIB, id, tracker: { ...LIB.tracker, repos: [`acme/${id}`], token: `W_${id.toUpperCase()}_TRACKER` }, agents: { key: `W_${id.toUpperCase()}_KEY` } })).status).toBe(200);
    await runInDurableObject(inst(), (o: Instance) => void o.host.store.exec("UPDATE workspaces SET owner = '201' WHERE id IN ('x1', 'x2')"));
    const LIMIT = "You have 2 workspaces, the most this instance allows; delete one first.";
    const before = await state();
    await dm(201, "/setup");
    expect(screen(201)).toContain(LIMIT);
    await tap(201, "w:new");
    expect(screen(201)).toContain(LIMIT);
    await tap(201, "m:import");
    await dm(201, JSON.stringify(LIB));
    expect(screen(201)).toContain(LIMIT);
    const r = await fetcher(new Request("https://flowee.test/pending", { method: "POST", headers: { "cf-connecting-ip": "10.9.9.9" }, body: JSON.stringify({ workspace: LIB }) }));
    await dm(201, `/start ${((await r.json()) as { link: string }).link.split("=")[1]}`);
    expect(screen(201)).toContain(LIMIT);
    expect(await state()).toBe(before);
    await tap(201, "m:pause:x1");
    expect((await doc("x1")).paused).toBe(true);
  });

  it("someone allowed nothing, in a private chat: the welcome, then one sentence for each way in, and nothing changes", async () => {
    await world();
    const before = await state();
    await dm(999, "/start");
    expect(screen(999)).toContain("Welcome to Flowee");
    await tap(999, "w:new");
    expect(screen(999)).toContain(SETUP_NO);
    await dm(999, "/setup");
    expect(screen(999)).toContain(SETUP_NO);
    await dm(999, "/workspaces");
    expect(screen(999)).toContain("You have none yet.");
    await tap(999, "m:import");
    await dm(999, JSON.stringify(await current()));
    expect(screen(999)).toContain(IMPORT_NO);
    await tap(999, "m:edit:app:flow");
    expect(screen(999)).toContain(MENU_NO);
    expect(await state()).toBe(before);
  });

  it("a removed terminal key opens neither the setup seat nor the workspace from then on", async () => {
    await world();
    expect((await seat("tui-ann")).refused).toBeUndefined();
    await dm(777, "/start");
    await tap(777, "m:pplrm:app:ann:yes");
    expect(await people()).toEqual(["ben"]);
    expect((await seat("tui-ann")).refused).toBe(KEY_NO);
    expect((await new Scripted("tui-ann", "app", "x", fetcher).sync()).status).toBe(401);
    await tap(777, "m:pplrm:app:ben:yes");
    expect(toast()).toBe("⚠️ The last person stays: add another one first.");
    expect(await people()).toEqual(["ben"]);
  });

  it("removing a person the workspace does not have is refused and changes nothing", async () => {
    await world();
    await dm(777, "/start");
    const before = await people();
    await tap(777, "m:pplrm:app:ghost:yes");
    expect(toast()).toBe("⚠️ The workspace 'app' has no person 'ghost'.");
    expect(await people()).toEqual(before);
  });
});

describe("the standalone mode: none of the management is reachable", () => {
  const nothing = () =>
    expect(JSON.stringify(tg.calls), "a management screen in the standalone mode").not.toMatch(/Your workspaces|New workspace|Not yours to manage|You cannot set up|Invite not valid|You manage|Import a configuration|Not imported|m:ws:|w:new/);

  it("chat buttons: a menu button in a bound chat or elsewhere shows no menu", async () => {
    for (const data of ["m:ws:shop", "m:list", "m:mg:shop", "m:mgadd:shop", "m:del:shop:yes", "m:import", "w:new"]) {
      await post("/telegram", { update_id: ++uid, callback_query: { id: `q${uid}`, from: { id: 100000001 }, data, message: { message_id: 1, chat: { id: 100000001 } } } }, env);
      await post("/telegram", { update_id: ++uid, callback_query: { id: `q${uid}`, from: { id: 12345 }, data, message: { message_id: 1, chat: { id: 12345 } } } }, env);
    }
    nothing();
  });

  it("typed commands: /setup, /workspaces and /start in a chat no workspace is bound to are dropped", async () => {
    for (const t of ["/setup", "/workspaces", "/start"]) await dm(12345, t, env);
    expect(tg.calls).toEqual([]);
    await dm(100000001, "/setup", env);
    await dm(100000001, "/workspaces", env);
    nothing();
  });

  it("a pasted document and a sent file are no import", async () => {
    await dm(12345, JSON.stringify(LIB), env);
    files.standalone = JSON.stringify(LIB);
    await post("/telegram", msg(12345, undefined, undefined, { document: { file_id: "standalone", file_name: "lib.json", file_size: 10 } }), env);
    expect(tg.calls).toEqual([]);
  });

  it("an invite (/start i_…) and a claim (/start c_…) do nothing", async () => {
    await dm(12345, `/start i_${"0".repeat(32)}`, env);
    await dm(12345, `/start c_${"0".repeat(32)}`, env);
    expect(tg.calls).toEqual([]);
    await dm(100000001, `/start i_${"0".repeat(32)}`, env);
    nothing();
  });

  it("the terminal: a workspace's manager key gets no setup seat", async () => {
    const ann = new Scripted("tui-ann", "@instance", "x", standalone);
    expect((await ann.me()).body.workspaces.map((w: { id: string }) => w.id)).not.toContain("@instance");
    expect((await ann.sync()).body).toEqual({ ok: false, error: "forbidden", message: SEAT_NO });
    expect((await new Scripted("tui-nobody", "@instance", "x", standalone).sync()).status).toBe(401);
  });

  it("/admin and /pending: 501 with no, a wrong and any token", async () => {
    const e = { ...env, FLOWEE_ADMIN_TOKEN: "admin-test" } as typeof env;
    for (const token of ["", "admin-wrong", "admin-test"])
      for (const [method, path] of [["GET", "/admin/workspaces"], ["PUT", "/admin/workspaces/lib"], ["DELETE", "/admin/workspaces/shop"], ["POST", "/admin/workspaces/shop/people"]]) {
        const r = await worker.fetch(new Request(`https://flowee.test${path}`, { method, headers: token ? { authorization: `Bearer ${token}` } : {}, body: method === "GET" || method === "DELETE" ? undefined : JSON.stringify(LIB) }), e);
        expect([r.status, ((await r.json()) as { error: string }).error], `${token} ${method} ${path}`).toEqual([501, "unsupported"]);
      }
    const r = await worker.fetch(new Request("https://flowee.test/pending", { method: "POST", body: JSON.stringify({ workspace: LIB }) }), e);
    expect(r.status).toBe(501);
  });
});
