// The Telegram side against docs/envoy.md (row numbers in the test names): exact texts and button layouts.
import { runDurableObjectAlarm } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { richHtml } from "../src/adapters/chat-telegram";
import { texts as textsOf } from "../src/config/registry";
import { SLOT } from "../src/core/repos";
import { counts } from "../src/envoy/envoy";
import { nav as navV, newBar as newBarV, okRow as okRowV } from "../src/envoy/render";
import workspaces from "./workspaces.json";
import type { FakeGitHub, FakePaste, FakeTelegram } from "./fake";
import { CARD_Q, CARD_TEST, call, claim, hook, inFlow, setup, stub, wipe } from "./helpers";

const nav = (...a: Parameters<typeof navV>) => richHtml(navV(...a));
const newBar = () => richHtml(newBarV());
const okRow = () => richHtml(okRowV());
const WELCOME = textsOf(workspaces.workspaces[0] as never).welcome.split("\n").filter((l) => l.trim()).join("\n");

let gh: FakeGitHub;
let app: FakeGitHub;
let lib: FakeGitHub;
let tg: FakeTelegram;
let paste: FakePaste;
let uid = 1;
beforeEach(async () => {
  ({ gh, app, lib, tg, paste } = setup());
  await wipe();
});
afterEach(() => void vi.useRealTimers());

const OWNER = { id: 100000001, is_bot: false, first_name: "Ann" };
const BOT = { id: 999, is_bot: true, first_name: "Shop Envoy" };
const CHAT = { id: 100000001, type: "private" };
const msg = (text: string | undefined, reply?: number, extra: Record<string, unknown> = {}) => ({
  update_id: uid++,
  message: {
    message_id: 5000 + uid,
    from: OWNER,
    chat: CHAT,
    date: 1,
    ...(text === undefined ? {} : { text }),
    ...(reply ? { reply_to_message: { message_id: reply, from: BOT } } : {}),
    ...extra,
  },
});
const press = (data: string, message_id = 1) => ({
  update_id: uid++,
  callback_query: { id: `q${uid}`, from: OWNER, data, message: { message_id, chat: CHAT } },
});
const html = (p: Record<string, any>) => (p.rich_message?.html ?? "") as string;
const rich = () => tg.sent("sendRichMessage");
const toasts = () => tg.of("answerCallbackQuery").map((a) => a.text);
/** The envoy's notices (rich, one paragraph per line, a digest's items as a table) as text, one line per paragraph or row. */
const isNotice = (m: Record<string, any>) => !m.reply_markup?.force_reply && !/<details|Older ticket|<th>|data="t"|data="f"/.test(html(m));
const texts = () =>
  rich()
    .filter(isNotice)
    .map((m) =>
      html(m)
        .replace(/<tg-button-row.*$/s, "")
        .replace(/<\/(p|tr)>(?=<(p|tr|table)[ >])/g, "\n")
        .replace(/<\/?(p|table|tr|td)( [^>]*)?>/g, ""),
    );
const reactions = () => tg.of("setMessageReaction").map((r) => r.reaction[0].emoji);
const status = (n: number) => inFlow((f) => f.rows<{ status: string }>("SELECT status FROM inbox WHERE n = ?", n)[0]?.status);
const ISSUE = (n: number) => `https://github.com/acme/shop/issues/${n}`;
const Q1 = (cid: number, n = 1, age = "⏳ 0 min", open = false) =>
  `<p>❓ <b>Question</b> · <a href="${ISSUE(n)}#issuecomment-${cid}">#${n}</a> · ${age}</p><p><b>Ticket ${n}</b></p><details${open ? " open" : ""}><summary>Details</summary><p><b>Question:</b></p><p>Blue or green? I recommend blue.</p></details>`;

/** Escalates #n; returns the id of its new-item note. */
async function escalated(n = 1, card = CARD_Q) {
  gh.add({ number: n, state_label: "board review" });
  await call("board", "escalate", { n, comment: card });
  const id = rich().at(-1)?.id as number;
  tg.calls = [];
  return id;
}

/** /start: returns the ids of the card and the bar. */
async function start() {
  await hook(msg("/start"));
  const [c, b] = rich().slice(-2);
  tg.calls = [];
  return { card: c.id, bar: b.id };
}

describe("webhook and owner (51)", () => {
  it("refuses a wrong or missing secret", async () => {
    expect((await hook(msg("/start"), "nope")).status).toBe(403);
    expect(tg.calls).toEqual([]);
  });

  it("ignores everyone but the owner's private chat, without a reply", async () => {
    const u = msg("/start");
    u.message.from = { ...OWNER, id: 42 };
    expect((await hook(u)).status).toBe(200);
    const g = msg("/start");
    g.message.chat = { id: -5, type: "group" };
    await hook(g);
    await hook({ update_id: uid++, callback_query: { id: "x", from: { id: 42 }, data: "n" } });
    expect(tg.calls).toEqual([]);
  });

  it("a retried update is handled once", async () => {
    const note = await escalated();
    const u = msg("Green.", note);
    await hook(u);
    await hook(u);
    expect(gh.issues.get(1)?.comments.filter((c) => c.body === "Ann: Green.")).toHaveLength(1);
  });
});

describe("cards and notes (12-18, 20, 47)", () => {
  it("escalate sends the folded card with a centred ✅ OK and sets the menu counts (2)", async () => {
    gh.add({ number: 1, state_label: "board review" });
    expect((await call("board", "escalate", { n: 1, comment: CARD_Q })).body.telegram).toBe("sent");
    const [note] = rich();
    expect(html(note)).toBe(Q1(1) + okRow());
    expect(note.chat_id).toBe("100000001");
    expect(tg.of("setMyCommands")[0]).toEqual({
      commands: [
        { command: "start", description: "what this bot does" },
        { command: "inbox", description: "1 open items" },
        { command: "postponed", description: "0 postponed tickets" },
        { command: "new", description: "new ticket" },
        { command: "overview", description: "every open ticket" },
      ],
      scope: { type: "chat", chat_id: "100000001" },
    });
  });

  it("the cron picks up human review tickets: none on the first pass, a note for later ones; gone ones leave (20)", async () => {
    gh.add({ number: 3, state_label: "human review" }).comments.push({ id: 30, body: `Board: escalated\n\n${CARD_Q}` });
    await inFlow((f) => f.cron());
    expect(rich().filter((m) => !isNotice(m))).toEqual([]);
    expect(await status(3)).toBe("sent");
    gh.add({ number: 4, state_label: "human review" }).comments.push({ id: 40, body: "Tester: something <odd>" });
    await inFlow((f) => f.cron());
    expect(html(rich().filter((m) => !isNotice(m))[0])).toBe(
      `<p>👀 <b>Review</b> · <a href="${ISSUE(4)}#issuecomment-40">#4</a> · ⏳ 0 min</p><p><b>Ticket 4</b></p><details><summary>Details</summary><p>Tester: something &lt;odd&gt;</p></details>${okRow()}`,
    );
    gh.issues.get(3)!.labels = [{ name: "needs triage" }];
    await inFlow((f) => f.cron());
    expect(await status(3)).toBe("gone");
  });

  it("Telegram down: queued, the cron sends it", async () => {
    gh.add({ number: 1, state_label: "board review" });
    tg.down = true;
    expect((await call("board", "escalate", { n: 1, comment: CARD_TEST })).body.telegram).toBe("queued");
    tg.down = false;
    tg.calls = [];
    await inFlow((f) => f.cron());
    expect(html(rich()[0])).toContain("<p>🧪 <b>Test</b>");
  }, 30_000); // ~0.2 s alone, past 5 s in a loaded parallel run
});

describe("the bar (21-28)", () => {
  it("/start shows the first card with ForceReply, the bar as a reply to it (4, 21, 22)", async () => {
    await escalated(1, CARD_TEST);
    await hook(msg("/start"));
    const [c, b] = rich();
    expect(c.reply_markup).toEqual({ force_reply: true, input_field_placeholder: "Your test result…" });
    expect(html(c)).toContain("<details open><summary>Details</summary><p><b>Changed:</b></p><p>Lessons load faster</p>");
    expect(html(b)).toBe(nav(1, 1, { owner: 1 }));
    expect(html(b)).toBe(
      '<table bordered striped compact><tr><td align="center">👤 1</td></tr></table><tg-button-row align="center"><tg-button type="callback_data" data="t">➕ New ticket</tg-button><tg-button type="callback_data" data="W:0">📊 Overview</tg-button></tg-button-row><tg-button-row align="center"><tg-button type="callback_data" data="p">◀ Prev</tg-button><tg-button type="callback_data" data="k">✅ OK</tg-button><tg-button type="callback_data" data="s">⏭ Skip</tg-button><tg-button type="callback_data" data="L:0">📥 Inbox</tg-button><tg-button type="callback_data" data="n">▶ Next</tg-button></tg-button-row>',
    );
    expect(b.reply_parameters).toEqual({ message_id: c.id, allow_sending_without_reply: true });
    await hook(msg("/start"));
    expect(tg.of("deleteMessage").map((d) => d.message_id)).toContain(b.id);
  });

  it("/start with nothing open: the bar alone", async () => {
    await hook(msg("/start"));
    expect(rich().map(html)).toEqual([nav(undefined, 0)]);
    expect(html(rich()[0]).startsWith("<p>✨ Inbox empty</p>")).toBe(true);
  });

  it("the bar counts the open tickets per group, from the mirror alone (21)", async () => {
    const states = ["needs triage", "ready", "ready", "back to development", "ready for testing", "board review", "in development", "testing", "testing", "postponed"];
    states.forEach((s, i) => gh.add({ number: i + 2, state_label: s }));
    // no state and two states: the board's to fix
    gh.add({ number: 20 });
    gh.add({ number: 21, state_label: ["ready", "testing"] });
    await claim(2, "board", "board");
    await escalated(1);
    await inFlow((f) => f.cron());
    const row = (m: Record<string, any>) => html(m).match(/<table.*<\/table>/)?.[0];
    const TABLE = (...cells: string[]) => `<table bordered striped compact><tr>${cells.map((c) => `<td align="center">${c}</td>`).join("")}</tr></table>`;
    const before = gh.auth.length;
    const { bar } = await start();
    await hook(press("L:0", bar));
    await hook(press("b", bar));
    expect(gh.auth.length).toBe(before);
    const back = tg.of("editMessageText").at(-1) as never;
    expect(html(back)).toBe(nav(1, 1, { queued: 8, building: 1, testing: 2, owner: 1, parked: 1 }));
    expect(row(back)).toBe(TABLE("📥 8", "🛠 1", "🔬 2", "👤 1", "💤 1"));
    // ready -> in development: one less queued, one more being built, at the next redraw
    gh.issues.get(3)!.labels = [{ name: "in development" }];
    gh.issues.get(11)!.state = "closed";
    await inFlow((f) => f.cron());
    await hook(press("s", bar));
    expect(row(rich().at(-1) as never)).toBe(TABLE("📥 7", "🛠 2", "🔬 2", "👤 1"));
  });

  it("the groups come from the flow's state meta: the samples extension, a flow holding releases (21)", async () => {
    const { keyed, relmain } = setup();
    ["needs samples", "in procurement", "in procurement", "samples unobtainable", "ready"].forEach((s) => keyed.add({ state_label: s }));
    expect(await inFlow((f) => counts(f), "keyed")).toEqual({ queued: 2, building: 2, owner: 1 });
    ["awaiting release", "testing"].forEach((s) => relmain.add({ state_label: s }));
    expect(await inFlow((f) => counts(f), "relmain")).toEqual({ testing: 1, release: 1 });
    expect(await inFlow((f) => f.flow.states.includes("awaiting release"))).toBe(false);
  });

  it("plain messages under the card are collected; ▶ Next sends them (23, 35)", async () => {
    await escalated();
    const { card } = await start();
    await hook(msg("The list is empty"));
    await hook(msg("and slow"));
    expect(reactions()).toEqual(["✍", "✍"]);
    expect(gh.last(1)).toContain("Board:");
    const bar = rich().at(-1)?.id as number;
    tg.calls = [];
    await hook(press("n", bar));
    expect(gh.last(1)).toBe("Ann: The list is empty\n\nand slow");
    expect(gh.label(1)).toEqual(["needs triage"]);
    expect(tg.of("editMessageText")[0]).toMatchObject({ message_id: card });
    expect(html(tg.of("editMessageText")[0])).toContain("· ✓ answered 0 min ago");
    expect(toasts()).toEqual(["✨ Inbox empty"]);
  });

  it("✅ OK on the bar records OK and moves on; on a note only the note changes (26)", async () => {
    const note1 = await escalated(1);
    await escalated(2);
    const { card, bar } = await start();
    await hook(press("k", bar));
    expect(gh.last(1)).toBe("Ann: OK");
    expect(toasts()).toEqual(["✅ #1 OK"]);
    expect(tg.of("editMessageText")[0]).toMatchObject({ message_id: card });
    expect(rich()[0].reply_markup.force_reply).toBe(true);
    expect(html(rich()[0])).toContain("#2</a>");
    tg.calls = [];
    await hook(press("k", note1));
    expect(toasts()).toEqual(["#1 isn't open"]);
    const note3 = await escalated(3);
    await hook(press("k", note3));
    expect(html(tg.of("editMessageText")[0])).toBe(Q1(4, 3, "✓ answered 0 min ago"));
    expect(toasts()).toEqual(["✅ #3 OK"]);
    await hook(press("k", 77));
    expect(toasts().at(-1)).toBe("Nothing to OK here");
  });

  it("⏭ Skip puts the item last, ◀ Prev goes back to it (24, 25)", async () => {
    await escalated(1);
    await escalated(2);
    const { bar } = await start();
    await hook(press("s", bar));
    expect(toasts()).toEqual(["⏭ #1 moved to the end"]);
    expect(html(rich()[0])).toContain("#2</a>");
    await hook(press("p"));
    expect(html(rich().at(-2) as never)).toContain("#1</a>");
    await hook(press("p"));
    expect(toasts().at(-1)).toBe("Nothing before this one");
    await hook(msg("/skip"));
    expect(texts().at(-1)).toBe("⏭ #1 moved to the end");
    await hook(msg("typed"));
    await hook(press("s"));
    expect(toasts().at(-1)).toBe("📨 #2 sent");
    expect(gh.last(2)).toBe("Ann: typed");
  });

  it("📥 Inbox, paging, Open and « Back take turns in the bar (5, 27, 28)", async () => {
    for (let n = 1; n <= 9; n++) await escalated(n);
    await hook(msg("/inbox"));
    const [list] = rich();
    expect(html(list).startsWith("<p><b>9 open · 0 answered today</b></p><table bordered striped compact>")).toBe(true);
    expect(html(list)).toContain(
      '<tr><td>1</td><td>Question</td><td>0 min</td><td>Ticket 1</td><td><tg-button type="callback_data" style="primary" data="o:1:1">Open</tg-button></td></tr>',
    );
    expect(html(list)).toContain('<tg-button type="disabled">1/2</tg-button>');
    await hook(press("L:1", list.id));
    const [page2] = tg.of("editMessageText");
    expect(page2.message_id).toBe(list.id);
    expect(html(page2)).toContain("<td>9</td>");
    expect(html(page2)).not.toContain("<td>1</td>");
    await hook(press("o:9:9"));
    expect(html(rich().at(-2) as never)).toContain("#9</a>");
    // the counts are the open tickets as last listed
    await inFlow((f) => f.cron());
    await hook(press("b", list.id));
    expect(html(tg.of("editMessageText").at(-1) as never)).toBe(nav(9, 9, { owner: 9 }));
  });

  it("📊 Overview and /overview: every open ticket, who has it, in order (56)", async () => {
    const t0 = Date.now();
    gh.add({ number: 1, state_label: "postponed" });
    await escalated(2);
    gh.add({ number: 3, state_label: "ready for testing" });
    gh.add({ number: 4, state_label: "ready" });
    gh.add({ number: 5, state_label: "needs triage" });
    gh.add({ number: 6, state_label: "board review" });
    gh.add({ number: 7, state_label: "testing" });
    await claim(7, "tester", "tester", t0 - 5 * 60e3);
    gh.add({ number: 8, state_label: "in development" });
    await claim(8, "dev1", "developer", t0 - 30 * 60e3);
    gh.add({ number: 9, state_label: "in development" });
    // two state labels: no state, the board's to fix
    gh.add({ number: 10, state_label: ["ready", "testing"] });
    await inFlow((f) => f.cron());
    tg.calls = [];
    await hook(msg("/overview"));
    const [p1] = rich();
    expect(html(p1).startsWith("<p><b>📊 10 open tickets</b></p><table bordered striped compact><tr><th>#</th><th>State</th><th>Who</th><th>For</th><th>Title</th>")).toBe(true);
    const rows = (v: string) => [...v.matchAll(/<tr><td>(\d+)<\/td><td>([^<]*)<\/td><td>([^<]*)<\/td><td>([^<]*)<\/td>/g)].map((m) => m.slice(1).join(" "));
    expect(rows(html(p1))).toEqual([
      "8 in development dev1 30 min",
      "7 testing tester 5 min",
      "5 needs triage board ",
      "6 board review board ",
      "10 ? board ",
      "4 ready developer ",
      "9 in development developer ",
      "3 ready for testing tester ",
    ]);
    expect(html(p1)).toContain(`<td><tg-button type="url" url="${ISSUE(8)}">Open</tg-button></td>`);
    await hook(press("W:1", p1.id));
    expect(rows(html(tg.of("editMessageText").at(-1) as never))).toEqual(["2 human review you ", "1 postponed postponed "]);
  });

  it("📊 Overview and the former /working: paging, « Back; nothing open (55, 56)", async () => {
    const back = '<tg-button-row align="center"><tg-button type="callback_data" data="b">« Back</tg-button></tg-button-row>';
    await hook(msg("/working"));
    const [view] = rich();
    expect(html(view)).toBe(`<p>✨ Nothing open</p>${back}`);
    const t0 = Date.now();
    for (let n = 1; n <= 9; n++) {
      gh.add({ number: n, state_label: "in development" });
      await claim(n, n % 2 ? "dev1" : "dev2", "developer", t0 - (20 - n) * 60e3);
    }
    // a claim on a ticket that is no longer open is not shown
    await claim(10, "dev1", "developer", t0 - 3600e3);
    // the open tickets as the envoy last read them: the cron's listing
    await inFlow((f) => f.cron());
    tg.calls = [];
    await hook(press("W:0", view.id));
    const [p1] = tg.of("editMessageText");
    expect(p1.message_id).toBe(view.id);
    expect(html(p1).startsWith("<p><b>📊 9 open tickets</b></p><table bordered striped compact><tr><th>#</th><th>State</th><th>Who</th><th>For</th><th>Title</th>")).toBe(true);
    expect(html(p1)).toContain(`<tr><td>1</td><td>in development</td><td>dev1</td><td>19 min</td><td>Ticket 1</td><td><tg-button type="url" url="${ISSUE(1)}">Open</tg-button></td></tr>`);
    expect(html(p1)).toContain('<tg-button type="disabled">1/2</tg-button>');
    expect(html(p1)).not.toContain("<td>9</td>");
    await hook(press("W:1", view.id));
    expect(html(tg.of("editMessageText").at(-1) as never)).toContain("<td>9</td><td>in development</td><td>dev1</td><td>11 min</td>");
    // a stale page shows the current data
    await inFlow((f) => f.sql.exec("DELETE FROM claims WHERE n > 2"));
    await hook(press("W:1", view.id));
    expect(html(tg.of("editMessageText").at(-1) as never)).toContain("<td>9</td><td>in development</td><td>developer</td><td></td>");
    await hook(press("b", view.id));
    expect(html(tg.of("editMessageText").at(-1) as never)).toBe(nav(undefined, 0, { building: 9 }));
  });

  it("📊 Overview over several repositories shows alias#n (56)", async () => {
    await wipe("multi");
    app.add({ number: 3, state_label: "in development" });
    lib.add({ number: 3, state_label: "ready" });
    await claim(3, "dev1", "developer", Date.now(), "multi");
    await claim(SLOT + 3, "tester", "tester", Date.now(), "multi");
    await hook({ update_id: uid++, message: { message_id: 70100, from: { id: 777 }, chat: { id: 777, type: "private" }, date: 1, text: "/overview" } });
    const v = html(rich().at(-1) as never);
    expect(v).toContain("<p><b>📊 2 open tickets</b></p>");
    expect(v).toContain("<tr><td>app#3</td><td>in development</td><td>dev1</td>");
    expect(v).toContain("<tr><td>lib#3</td><td>ready</td><td>tester</td>");
  });
});

describe("search, numbers, postponed (29-32)", () => {
  it("🔎 Search asks with ForceReply; replies search; « Back (10, 29)", async () => {
    await escalated(1);
    await escalated(2, "### For Ann\nKind: question\nQuestion: Is the thumbnail grid right?");
    await hook(msg("/todo"));
    const bar = rich()[0].id;
    await hook(press("f", bar));
    const prompt = rich().at(-1) as ReturnType<typeof rich>[number];
    expect(html(prompt)).toBe("<p>🔎 Search</p>");
    expect(prompt.reply_markup).toEqual({ force_reply: true, input_field_placeholder: "Words to find…" });
    await hook(msg("thumb", prompt.id));
    const res = rich().at(-1) as ReturnType<typeof rich>[number];
    expect(html(res).startsWith("<p>🔎 <b>thumb</b> · 1 found</p>")).toBe(true);
    expect(html(res)).toContain("<table bordered striped compact><tr><td><b>#2</b> Is the <b>thumbnail</b> grid right</td></tr></table>");
    expect(gh.last(1)).toContain("Board:");
    await hook(msg("zzz", res.id));
    expect(html(rich().at(-1) as never)).toContain("<p>No open item matches <b>zzz</b></p>");
    await hook(msg("--", rich().at(-1)?.id));
    expect(texts().at(-1)).toBe("🔎 Type a few words to find.");
    await hook(msg("/search"));
    expect(texts().at(-1)).toBe("Usage: /search words to find");
  });

  it("a typed number opens that item; unknown: Not in your inbox (32)", async () => {
    await escalated(1);
    await hook(msg("#1"));
    expect(rich()[0].reply_markup.force_reply).toBe(true);
    await hook(msg("99"));
    expect(texts()).toEqual(["#99: Not in your inbox"]);
  });

  it("/postponed lists parked tickets; Open sends the card alone; a reply to it is the answer (6, 31)", async () => {
    gh.add({ number: 5, state_label: "postponed" }).comments.push({ id: 50, body: `Board: parked\n\n${CARD_Q}` });
    await inFlow((f) => f.cron());
    tg.calls = [];
    await hook(msg("/postponed"));
    const [list] = rich();
    expect(html(list).startsWith("<p><b>💤 1 postponed</b></p>")).toBe(true);
    expect(html(list)).toContain('data="q:5:50">Open');
    expect(html(list)).not.toContain('data="f"');
    await hook(press("q:5:50", list.id));
    const c = rich().at(-1) as ReturnType<typeof rich>[number];
    expect(html(c)).toContain('<p>💤 <b>Postponed</b> · <a href="https://github.com/acme/shop/issues/5#issuecomment-50">#5</a>');
    expect(html(c)).toContain("<details open>");
    expect(c.reply_markup).toBeUndefined();
    await hook(msg("Go ahead now", c.id));
    expect(gh.last(5)).toBe("Ann: Go ahead now");
    expect(gh.label(5)).toEqual(["needs triage"]);
    await inFlow((f) => f.cron());
    await hook(press("q:5:50", list.id));
    expect(toasts().at(-1)).toBe("#5 isn't postponed any more");
  });
});

describe("answers (34-42)", () => {
  it("a reply to a note is the whole answer: 👀 then 👍 (36)", async () => {
    const note = await escalated();
    await hook(msg("Blue.", note));
    expect(gh.last(1)).toBe("Ann: Blue.");
    expect(reactions()).toEqual(["👀", "👍"]);
    expect(await status(1)).toBe("answered");
    expect(html(rich().at(-1) as never)).toBe(nav(undefined, 0, { owner: 1 }));
  });

  it("not recorded: the warning as a reply, 👎, open again (37)", async () => {
    const note = await escalated();
    gh.fail = () => 503;
    const u = msg("Blue.", note);
    await hook(u);
    expect(reactions()).toEqual(["👀", "👎"]);
    expect(rich().filter(isNotice)[0]).toMatchObject({
      rich_message: { html: "<p>⚠️ #1: not recorded: GitHub answered 503 for reading #1</p>" },
      reply_parameters: { message_id: u.message.message_id },
    });
    expect(await status(1)).toBe("sent");
  });

  it("collected text that fails is kept: It is open again (37)", async () => {
    await escalated();
    const { bar } = await start();
    await hook(msg("Blue."));
    gh.fail = () => 503;
    await hook(press("n", bar));
    expect(texts().at(-1)).toBe("⚠️ #1: not recorded: GitHub answered 503 for reading #1. It is open again and your text is kept.");
  });

  it("nothing on screen: Reply to a card to answer it; unknown commands are ignored, slash text is not (3, 38)", async () => {
    await hook(msg("hello"));
    await hook(msg("/inbox"));
    await hook(msg("/todo@OtherBot"));
    expect(texts()).toEqual(["Reply to a card to answer it."]);
    for (const t of ["/home/user/file is broken", "/ alone", "/"]) await hook(msg(t));
    expect(texts()).toHaveLength(4);
  });

  it("a command-shaped reply to a card, or caption of an album part, is not an answer (3)", async () => {
    const note = await escalated();
    await hook(msg("/something", note));
    await hook(msg("/todo@OtherBot blue", note));
    await hook(msg(undefined, note, { media_group_id: "g2", caption: "/ban@OtherBot", photo: [{ file_id: "a", width: 1, height: 1, file_size: 5 }] }));
    expect(tg.calls).toEqual([]);
    await inFlow((f) => f.sql.exec("UPDATE albums SET ts = ts - 5000"));
    await runDurableObjectAlarm(stub());
    expect(tg.sent("setMessageReaction")).toEqual([]);
    expect(gh.issues.get(1)?.comments.filter((c) => c.body.startsWith("Ann:"))).toHaveLength(0);
    await hook(msg("/search@shopenvoybot Ticket"));
    expect(tg.calls.length).toBeGreaterThan(0);
  });

  it("photos and files are uploaded to paste.example and linked (39)", async () => {
    const note = await escalated();
    const u = msg(undefined, note, {
      caption: "See this",
      photo: [
        { file_id: "small", width: 90, height: 160, file_size: 1000 },
        { file_id: "big", width: 720, height: 1280, file_size: 90000 },
      ],
    });
    await hook(u);
    const name = `screenshot-${u.message.message_id}.jpg`;
    expect(paste.uploads).toEqual([{ name, body: "bytes of big", auth: "paste-test", expire: "90d" }]);
    expect(gh.last(1)).toBe(`Ann: See this\n\n![${name}](https://paste.example/${name})`);
    const note2 = await escalated(2);
    await hook(msg(undefined, note2, { document: { file_id: "d", file_name: "my log.txt", mime_type: "text/plain", file_size: 12 } }));
    expect(gh.last(2)).toBe("Ann: [my_log.txt](https://paste.example/my_log.txt)");
  });

  it("too big, upload failure, voice and stickers are refused with the reference's texts (40, 41)", async () => {
    const note = await escalated();
    await hook(msg(undefined, note, { document: { file_id: "d", file_name: "big.mp4", file_size: 30 * 1024 * 1024 } }));
    paste.fail = true;
    await hook(msg(undefined, note, { document: { file_id: "d", file_name: "a.txt", file_size: 3 } }));
    await hook(msg(undefined, note, { voice: { file_id: "v", duration: 3 } }));
    await hook(msg(undefined, note, { sticker: { file_id: "s" } }));
    expect(texts()).toEqual([
      "⚠️ big.mp4 is over 20 MB, which bots can't download. Nothing recorded.",
      "⚠️ Upload failed (upload failed: 401 unauthorized). Nothing recorded.",
      "🎙 Sorry, voice messages aren't supported. Please type the answer (screenshots and files work).",
      "Sorry, I can only pass on text, photos, videos and files.",
    ]);
    expect(gh.last(1)).toContain("Board:");
  });

  it("an album is one answer (42)", async () => {
    const note = await escalated();
    const part = (id: string, caption?: string) =>
      msg(undefined, note, { media_group_id: "g1", photo: [{ file_id: id, width: 1, height: 1, file_size: 5 }], ...(caption ? { caption } : {}) });
    await hook(part("a", "Both broken"));
    await hook(part("b"));
    expect(tg.calls).toEqual([]);
    await inFlow((f) => f.sql.exec("UPDATE albums SET ts = ts - 5000"));
    expect(await runDurableObjectAlarm(stub())).toBe(true);
    expect(gh.issues.get(1)?.comments.filter((c) => c.body.startsWith("Ann:"))).toHaveLength(1);
    expect(gh.last(1)).toMatch(/^Ann: Both broken\n\n!\[screenshot-\d+\.jpg\]\(https:\/\/paste\.example\/screenshot-\d+\.jpg\)\n\n!\[screenshot-\d+\.jpg\]/);
  });

  it("an answer through the API re-renders the card on screen", async () => {
    await escalated();
    const { card } = await start();
    await call("owner", "answer", { n: 1, text: "Ann: blue" });
    expect(tg.of("editMessageText")[0]).toMatchObject({ message_id: card });
    expect(html(tg.of("editMessageText")[0])).toContain("✓ answered");
  });
});

describe("new ticket (7, 43-46)", () => {
  it("➕ asks, collects, files and records his words; a reply to the note adds", async () => {
    await hook(press("t"));
    const [prompt] = rich();
    expect(rich()).toHaveLength(1);
    // ✖ Cancel from the start
    expect(html(prompt)).toBe(
      '<p>➕ New ticket: send text and files, then press 📨 File ticket</p><tg-button-row align="center"><tg-button type="callback_data" data="X">✖ Cancel</tg-button></tg-button-row>',
    );
    // no forced reply: Telegram edits only messages without one, and a plain message reaches the draft
    expect(prompt.reply_markup).toBeUndefined();
    await hook(msg("Dark mode is too dark\nThe text is unreadable."));
    expect(reactions()).toEqual(["✍"]);
    expect(html(rich().at(-1) as never)).toBe(newBar());
    tg.calls = [];
    await hook(press("F"));
    // the prompt itself turns into the filing note: no deletion, no second message
    const st = { id: prompt.id as number };
    expect(tg.of("deleteMessage").map((d) => d.message_id)).not.toContain(st.id);
    expect(rich().some((m) => html(m).includes("Filing"))).toBe(false);
    expect(tg.of("editMessageText").filter((e) => e.message_id === st.id).map(html)).toEqual([
      "<p>⏳ Filing your ticket…</p>",
      '<p>🆕 <a href="https://github.com/acme/shop/issues/1">#1</a> filed for the Board</p>',
    ]);
    const i = gh.issues.get(1)!;
    expect(i.title).toBe("Dark mode is too dark");
    expect(i.body).toBe(
      "Filed by Ann through Envoy; the Board writes the spec from his words.\n\n> Dark mode is too dark\n> The text is unreadable.\n",
    );
    expect(gh.last(1)).toBe("Ann: Dark mode is too dark\nThe text is unreadable.");
    await hook(msg("Also on mobile.", st.id));
    expect(gh.last(1)).toBe("Ann: Also on mobile.");
    expect(reactions().slice(-2)).toEqual(["👀", "👍"]);
  });

  it("Nothing written yet; ✖ Cancel drops it; /new is ➕", async () => {
    await hook(press("F"));
    expect(toasts()).toEqual(["Nothing written yet"]);
    await hook(msg("/new"));
    expect(html(rich()[0])).toContain("➕ New ticket");
    await hook(press("X"));
    expect(toasts().at(-1)).toBe("New ticket dropped");
    expect(html(rich().at(-1) as never)).toBe(nav(undefined, 0));
  });

  it("a prompt that cannot be edited gives way to a separate filing note", async () => {
    await hook(press("t"));
    const prompt = rich()[0].id as number;
    await hook(msg("Export is slow"));
    tg.refuse.editMessageText = "Bad Request: message to edit not found";
    tg.calls = [];
    await hook(press("F"));
    expect(tg.of("deleteMessage").map((d) => d.message_id)).toContain(prompt);
    expect(rich().map(html)).toContain("<p>⏳ Filing your ticket…</p>");
    expect(gh.issues.get(1)?.title).toBe("Export is slow");
  });

  it("with a card on screen ➕ and /new end its forced reply and send one prompt, tied to nothing; a reply to the draft bar adds to the draft", async () => {
    await escalated();
    const { card, bar } = await start();
    const deleted: unknown[] = [];
    for (const ask of [press("t"), msg("/new")]) {
      tg.calls = [];
      await hook(ask);
      const gone = tg.of("deleteMessage").map((d) => d.message_id);
      deleted.push(...gone);
      // the card's forced reply ends with a removed keyboard, on a message deleted at once
      const [clear, p] = rich();
      expect(rich()).toHaveLength(2);
      expect(clear.reply_markup).toEqual({ remove_keyboard: true });
      expect(gone).toContain(clear.id);
      expect(gone).not.toContain(card);
      expect(p.reply_markup).toBeUndefined();
      expect(p.reply_parameters).toBeUndefined();
      expect(html(p)).toContain('data="X">✖ Cancel');
    }
    expect(deleted).toContain(bar);
    const prompt = rich()[1].id as number;
    tg.calls = [];
    await hook(msg("Export is slow", prompt));
    expect(reactions()).toEqual(["✍"]);
    const draftBar = rich().at(-1) as Record<string, any>;
    expect(html(draftBar)).toBe(newBar());
    expect(draftBar.reply_parameters).toBeUndefined();
    await hook(msg("Also on mobile.", draftBar.id));
    expect(reactions()).toEqual(["✍", "✍"]);
    // a reply to another ticket's card stays with that ticket
    await hook(msg("Blue.", card));
    expect(gh.issues.get(1)?.comments.some((c) => c.body.startsWith("Ann:"))).toBe(false);
    await hook(press("F"));
    expect(gh.last(2)).toBe("Ann: Export is slow\n\nAlso on mobile.");
    const back = rich().filter((m) => /data="t"/.test(html(m))).at(-1) as Record<string, any>;
    expect(back.reply_parameters?.message_id).toBe(card);
  });

  it("command-shaped messages do not touch the draft; slash text does (3)", async () => {
    await hook(press("t"));
    await hook(msg("/unknown"));
    await hook(msg("/new@OtherBot"));
    expect(reactions()).toEqual([]);
    await hook(msg("/home/user/file is broken"));
    expect(reactions()).toEqual(["✍"]);
    await hook(press("F"));
    expect(gh.issues.get(1)?.title).toBe("/home/user/file is broken");
  });

  it("a long first line is cut at a word", async () => {
    await hook(press("t"));
    await hook(msg("word ".repeat(40)));
    await hook(press("F"));
    expect(gh.issues.get(1)?.title).toMatch(/^(word ){15}word…$/);
  });
});

describe("closed tickets (57)", () => {
  const LINE = (n: number, emoji = "✅", title = `Ticket ${n}`) => `<p>${emoji} <a href="${ISSUE(n)}">#${n}</a> ${title}</p>`;
  const lines = () => rich().filter((m) => /^<p>(✅|🗑) <a /.test(html(m)));
  const cron = () => inFlow((f) => f.cron());

  it("approve sends one quiet ✅ line without buttons, for a ticket the owner never saw and for one answered; a long title is cut", async () => {
    gh.add({ number: 1, state_label: "board review", title: "x".repeat(80) });
    await call("board", "approve", { n: 1 });
    expect(lines()).toHaveLength(1);
    expect(lines()[0]).toMatchObject({ rich_message: { html: LINE(1, "✅", `${"x".repeat(69)}…`) }, disable_notification: true });
    expect(lines()[0].reply_markup).toBeUndefined();
    const note = await escalated(2);
    await hook(msg("Green.", note));
    tg.calls = [];
    await call("board", "approve", { n: 2 });
    expect(lines().map(html)).toEqual([LINE(2)]);
  });

  it("the tester's pass that closes sends ✅, drop sends 🗑", async () => {
    gh.add({ number: 1, state_label: "testing" });
    const c = gh.commit("feat: thing (#1)");
    await claim(1, "tester", "tester");
    expect((await call("tester", "pass", { n: 1, comment: "All good", build: c, gates: { sha: c, ok: true } })).body.state).toBe("closed");
    gh.add({ number: 2, state_label: "ready", title: "a <b> & c" });
    await call("board", "drop", { n: 2, comment: "duplicate" });
    expect(lines().map(html)).toEqual([LINE(1), LINE(2, "🗑", "a &lt;b&gt; &amp; c")]);
  });

  it("each close is told once: a retried command, later listings; a reopened ticket that closes again gets a second line", async () => {
    gh.add({ number: 1, state_label: "board review" });
    await cron();
    await call("board", "approve", { n: 1, comment: "fine" }, "k1");
    await call("board", "approve", { n: 1, comment: "fine" }, "k1");
    expect((await call("board", "approve", { n: 1 })).body.error).toBe("wrong_state");
    await cron();
    await cron();
    expect(lines().map(html)).toEqual([LINE(1)]);
    gh.issues.get(1)!.state = "open";
    await cron();
    gh.issues.get(1)!.state = "closed";
    await cron();
    await cron();
    expect(lines().map(html)).toEqual([LINE(1), LINE(1)]);
  });

  it("closed by hand on the tracker: ✅ once at the next listing; nothing for tickets closed before the first one", async () => {
    gh.add({ number: 1, state: "closed" });
    gh.add({ number: 2, state_label: "ready" });
    await cron();
    expect(lines()).toEqual([]);
    gh.issues.get(2)!.state = "closed";
    await cron();
    await cron();
    expect(lines().map(html)).toEqual([LINE(2)]);
  });

  it("the bar stays the last message; without a bar none is made", async () => {
    gh.add({ number: 1, state_label: "board review" });
    await call("board", "approve", { n: 1 });
    expect(rich().map(html)).toEqual([LINE(1)]);
    await hook(msg("/start"));
    const bar = rich().at(-1)!.id;
    tg.calls = [];
    gh.add({ number: 2, state_label: "board review" });
    await call("board", "approve", { n: 2 });
    expect(rich().map(html)).toEqual([LINE(2), nav(undefined, 0, {})]);
    expect(rich().map((m) => m.disable_notification)).toEqual([true, true]);
    expect(tg.of("deleteMessage").map((d) => d.message_id)).toEqual([bar]);
  });

  it("a chat that is down does not fail the close; the line is left out, never sent later twice", async () => {
    gh.add({ number: 1, state_label: "board review" });
    tg.down = true;
    expect((await call("board", "approve", { n: 1 })).body.state).toBe("closed");
    tg.down = false;
    tg.calls = [];
    await cron();
    expect(lines()).toEqual([]);
  });
});

describe("commands, digest, old interface (1-11, 33, 48, 49, 52)", () => {
  it("/stats", async () => {
    await escalated();
    await hook(msg("/stats"));
    expect(texts()).toEqual(["📋 1 open · ✅ 0 answered today\n⏳ oldest: #1 (0 min)"]);
  });

  it("the old interface's buttons open the card or the list (33)", async () => {
    await escalated();
    await hook(press("a:1:ok"));
    expect(rich()[0].reply_markup.force_reply).toBe(true);
    await hook(press("i:0", 300));
    expect(html(tg.of("editMessageText").at(-1) as never)).toContain("1 open · 0 answered today");
  });

  it("the morning digest: once, quietly, between 9 and 12 Zurich time (48)", async () => {
    await escalated();
    await inFlow((f) => f.sql.exec("INSERT OR REPLACE INTO meta VALUES ('digest_day', '2026-01-01')"));
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-23T08:30:00Z"));
    await inFlow((f) => f.cron());
    await inFlow((f) => f.cron());
    const d = rich().filter((m) => html(m).startsWith("<p>☀️"));
    expect(d).toHaveLength(1);
    expect(d[0]).toMatchObject({
      rich_message: {
        html: `<p>☀️ <b>Good morning: 1 open</b></p><table bordered striped compact><tr><td>❓ <a href="${ISSUE(1)}#issuecomment-1">#1</a> Ticket 1</td></tr></table><tg-button-row align="center"><tg-button type="callback_data" data="n">▶ Start</tg-button></tg-button-row>`,
      },
      disable_notification: true,
    });
  });

  it("the new version re-renders the old cards once and sends the welcome (49)", async () => {
    const { SELF } = await import("cloudflare:test");
    gh.add({ number: 1, state_label: "human review" });
    await inFlow((f) => {
      f.sql.exec(
        "INSERT INTO inbox (n, comment_id, kind, card, title, url, status, ts) VALUES (1, 7, 'question', ?, 'Ticket 1', ?, 'sent', ?)",
        JSON.stringify({ kind: "question", question: "Blue or green? I recommend blue." }),
        ISSUE(1),
        Date.now(),
      );
      f.sql.exec("INSERT INTO messages VALUES (42, 1, 'card', '<b>old</b>', 1)");
    });
    const r = (await (await SELF.fetch("https://flow.test/setup")).json<Record<string, Record<string, string>>>()).shop;
    expect(r).toMatchObject({ cards: "1/1 re-rendered", hello: "sent" });
    expect(tg.of("editMessageText")[0]).toMatchObject({ message_id: 42, rich_message: { html: Q1(7) + okRow() } });
    expect(texts()).toEqual([WELCOME, `📋 <b>1 open</b>\n❓ <a href="${ISSUE(1)}#issuecomment-7">#1</a> Ticket 1`]);
    await hook(msg("Green.", 42));
    expect(gh.last(1)).toBe("Ann: Green.");
    await inFlow((f) => f.sql.exec("DELETE FROM meta WHERE k = 'setup'"));
    tg.calls = [];
    const again = (await (await SELF.fetch("https://flow.test/setup")).json<Record<string, Record<string, string>>>()).shop;
    expect(again.hello).toBeUndefined();
    expect(texts()).toEqual([]);
  });

  it("a Worker already in use without old cards gets the welcome and the todo list once (49)", async () => {
    const { SELF } = await import("cloudflare:test");
    await escalated();
    await inFlow((f) => f.sql.exec("DELETE FROM meta WHERE k IN ('ui', 'setup')"));
    tg.calls = [];
    expect((await (await SELF.fetch("https://flow.test/setup")).json<Record<string, Record<string, string>>>()).shop.hello).toBe("sent");
    expect(texts()).toEqual([WELCOME, `📋 <b>1 open</b>\n❓ <a href="${ISSUE(1)}#issuecomment-1">#1</a> Ticket 1`]);
    expect(html(rich().filter(isNotice)[1])).toMatch(/<\/table><tg-button-row align="center"><tg-button type="callback_data" data="n">▶ Start<\/tg-button><\/tg-button-row>$/);
    expect(tg.of("editMessageText")).toEqual([]);
  });

  it("GET /setup publishes the profile, the commands and the webhook once (1, 52)", async () => {
    const { SELF } = await import("cloudflare:test");
    const first = (await (await SELF.fetch("https://flow.test/setup")).json<Record<string, Record<string, string>>>()).shop;
    expect(first).toEqual({ name: "set", description: "set", short_description: "set", commands: "set", photo: "set", webhook: "set" });
    expect(tg.of("setMyName")[0]).toEqual({ name: "Shop Envoy" });
    expect(tg.of("setMyDescription")[0]).toEqual({
      description: "Your shop review inbox as a todo list: tests, questions and decisions waiting for you, answered by replying.",
    });
    expect(tg.of("setMyShortDescription")[0]).toEqual({ short_description: "The shop review inbox as a todo list." });
    expect(tg.of("setMyCommands")[0]).toEqual({
      commands: [
        { command: "start", description: "what this bot does" },
        { command: "inbox", description: "open items" },
        { command: "postponed", description: "postponed tickets" },
        { command: "new", description: "new ticket" },
        { command: "overview", description: "every open ticket" },
      ],
    });
    const photo = tg.of("setMyProfilePhoto")[0];
    expect(JSON.parse(photo.photo)).toEqual({ type: "static", photo: "attach://f" });
    expect(tg.of("setWebhook")[0]).toEqual({
      url: "https://shop-envoy.example.workers.dev/telegram",
      secret_token: "hook-test",
      allowed_updates: ["message", "callback_query"],
    });
    tg.calls = [];
    expect((await (await SELF.fetch("https://flow.test/setup")).json<Record<string, Record<string, string>>>()).shop).toEqual({ setup: "current" });
    await inFlow((f) => f.cron());
    tg.calls = [];
    await inFlow((f) => f.cron());
    expect(tg.calls).toEqual([]);
    await inFlow((f) => f.sql.exec("DELETE FROM meta WHERE k = 'setup'"));
    const again = (await (await SELF.fetch("https://flow.test/setup")).json<Record<string, Record<string, string>>>()).shop;
    expect(Object.values(again)).toEqual(Array(6).fill("current"));
    expect(tg.calls.map((c) => c.method)).toEqual(["getWebhookInfo"]);
  });

  it("GET /setup answers 200 with an error entry for a workspace whose setup fails, the others as ever", async () => {
    const { SELF } = await import("cloudflare:test");
    tg.refuse.setWebhook = "Bad Request: bad webhook";
    const res = await SELF.fetch("https://flow.test/setup");
    expect(res.status).toBe(200);
    const all = await res.json<Record<string, Record<string, string>>>();
    expect(Object.keys(all)).toEqual(workspaces.workspaces.map((w) => w.id));
    expect(all.shop).toEqual({ error: "Telegram refused setWebhook: Bad Request: bad webhook." });
    expect(all.other.error).toBeUndefined();
    expect(all.keyed).toEqual({ chat: "none" });
  });
});
