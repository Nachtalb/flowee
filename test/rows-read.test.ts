// Storage rows read per call and per idle tick (docs/webhooks.md, "Storage rows read"): Cloudflare bills every row a
// query reads, so the minute's tick and the hot calls must read what they find, not every row stored. Counted with
// the cursor's rowsRead in the Workers pool; on the bun runtime (no counter) the same calls are held to their query
// plans: no full scan of a table that grows with time.
import { env, runInDurableObject } from "cloudflare:test";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { WORKSPACE_HEADER } from "../src/adapters/workspace-host";
import type { InstanceDoc } from "../src/config/document";
import { TABLES } from "../src/core/schema";
import type { Store, Value } from "../src/ports/store";
import type { Instance, Workspace } from "../src/runtime/cloudflare/worker";
import { deliver, GH, installHooks } from "./fake-hooks";
import { call, inObject } from "./helpers";
import workspaces from "./workspaces.json";

/** Tables whose rows pile up with time and use: a query of the hot paths may not scan them whole. */
const GROWING = ["mirror", "idem", "updates", "deliveries", "answers", "entered", "inbox", "messages", "handed", "origins", "commits", "tui_frames", "tui_files", "tui_log", "sessions", "pending", "kv", "workspaces", "vault"];
const STORED = 2000;

type Measured = { read?: number; scans: string[] };
const traced = new WeakMap<Store, [string, Value[]][]>();

/** The store's statements from now on, recorded (once per store object). */
function trace(s: Store) {
  let log = traced.get(s);
  if (log) return log;
  const sink: [string, Value[]][] = (log = []);
  traced.set(s, log);
  const exec = s.exec.bind(s);
  const rows = s.rows.bind(s);
  Object.assign(s, {
    exec: (q: string, ...a: Value[]) => (sink.push([q, a]), exec(q, ...a)),
    rows: (q: string, ...a: Value[]) => (sink.push([q, a]), rows(q, ...a)),
  });
  return log;
}

/** Full scans of growing tables in the plans of the statements recorded. */
function scans(s: Store, log: [string, Value[]][]) {
  const out = new Set<string>();
  for (const [q, a] of log) {
    if (!/^\s*(SELECT|DELETE|UPDATE)/i.test(q)) continue;
    for (const p of s.rows<{ detail: string }>(`EXPLAIN QUERY PLAN ${q}`, ...a)) {
      const t = /^SCAN (\w+)/.exec(p.detail)?.[1];
      if (t && GROWING.includes(t)) out.add(`${p.detail}: ${q}`);
    }
  }
  return [...out];
}

/** Rows read and full scans of one call, the store reached through `inside`. */
async function measure(inside: <R>(fn: (s: Store) => R) => Promise<R>, fn: () => Promise<unknown>): Promise<Measured> {
  const r0 = await inside((s) => {
    trace(s).length = 0;
    return s.rowsRead;
  });
  await fn();
  return inside((s) => ({ read: s.rowsRead === undefined ? undefined : s.rowsRead - (r0 ?? 0), scans: scans(s, [...(traced.get(s) ?? [])]) }));
}

const counted = (m: Measured) => m.read !== undefined;
const report: Record<string, Record<string, number | undefined>> = {};
// the numbers docs/webhooks.md gives: `npx vitest run test/rows-read.test.ts --silent=false`
afterAll(() => console.log(JSON.stringify(report, null, 1)));

describe("a workspace on webhooks", () => {
  const WS = "hooks";
  const inside = <R>(fn: (s: Store) => R) => inObject((o) => fn(o.host.store), WS);
  const tick = () => inObject((o: Workspace) => o.host.fetch(new Request("https://flowee/cron", { method: "POST", headers: { [WORKSPACE_HEADER]: WS } })), WS);
  const secret = () => inObject((o: Workspace) => o.host.runtime(WS).flow.events.secret(o.host.runtime(WS).flow.tracker.list[0]) as Promise<string>, WS);
  const OPEN = ["ready", "ready", "ready", "board review", "human review", "in development", "testing", "needs triage"];

  /** Rows that pile up: closed tickets the board keeps, handled updates, idempotency keys, deliveries, answers, gone cards. */
  const pile = (s: Store) => {
    const now = Date.now();
    for (let i = 0; i < STORED; i++) {
      const n = 1000 + i;
      s.exec("INSERT INTO mirror VALUES (?, ?)", n, JSON.stringify({ n, title: `T${n}`, body: "", open: false, labels: [], assignees: [], url: "u", createdAt: "2026-11-01T00:00:00Z", updatedAt: "2026-11-02T00:00:00Z" }));
      s.exec("INSERT INTO updates VALUES (?, ?)", 10_000_000 + i, now);
      s.exec("INSERT INTO idem VALUES (?, 'dev1', 200, '{}', ?)", `key-${i}`, now);
      s.exec("INSERT INTO deliveries VALUES (?, ?)", `delivery-${i}`, now);
      s.exec("INSERT INTO answers (n, ts, text, via) VALUES (?, ?, 'yes', 'api')", n, now - 2 * 86400e3);
      s.exec("INSERT INTO entered VALUES (?, 'closed', ?)", n, now);
      s.exec("INSERT INTO inbox (n, comment_id, kind, card, title, url, status, ts) VALUES (?, 1, 'question', '{}', 't', 'u', 'gone', ?)", n, now);
      s.exec("INSERT INTO messages VALUES (?, ?, 'card', NULL, 0)", 5_000_000 + n, n);
      s.exec("INSERT INTO handed VALUES (?, ?)", n, String(n).padStart(40, "0"));
      s.exec("INSERT INTO origins VALUES (?, 'board review', 'dev1', ?)", n, now);
      s.exec("INSERT INTO commits (slot, sha, subject, n) VALUES (0, ?, ?, ?)", String(n).padStart(40, "c"), `feat: x (#${n})`, n);
      s.exec("INSERT INTO tui_frames VALUES (?, ?)", `frame-${i}`, now);
    }
  };

  const round = async () => {
    const s = await secret();
    // a developer without a claim: `next` claims
    const dev = (await call("dev1", "queue", undefined, undefined, "h")).body.claim ? "dev2" : "dev1";
    return {
      tick: await measure(inside, tick),
      queue: await measure(inside, () => call("dev1", "queue", undefined, undefined, "h")),
      next: await measure(inside, () => call(dev, "next", {}, undefined, "h")),
      // a ticket's commits come through the index on their ticket, whatever else is listed
      show: await measure(inside, () => call("dev1", "show?n=6", undefined, undefined, "h")),
      delivery: await measure(inside, () => deliver(WS, WS, "issues", GH.issues("acme/hooks", 2), s)),
      alarm: await measure(inside, () => inObject((o: Workspace) => o.host.alarm(), WS)),
    };
  };
  let small: Awaited<ReturnType<typeof round>>;
  let large: typeof small;

  beforeAll(async () => {
    const fx = installHooks();
    await inObject((o) => {
      for (const t of TABLES) o.host.store.exec(`DELETE FROM ${t}`);
      o.host.reset();
    }, WS);
    for (const l of OPEN) fx.hk.add({ state_label: l });
    // registers the hook and lists once; the second tick is the first idle one
    await tick();
    await tick();
    // alarms run when the test says so
    await inObject((o: Workspace) => void (o.host.runtime(WS).flow.clock = { now: () => Date.now(), wake: async () => {} }), WS);
    small = await round();
    await inside(pile);
    large = await round();
    for (const k of Object.keys(small) as (keyof typeof small)[]) report[`workspace ${k}`] = { [`${OPEN.length} open`]: small[k].read, [`+${STORED} stored per table`]: large[k].read };
  });

  it("no call scans a table that grows with time", () => {
    for (const m of [small, large]) for (const [k, v] of Object.entries(m)) expect(v.scans, k).toEqual([]);
  });

  it("the idle tick reads the same few rows however many are stored", () => {
    if (!counted(small.tick)) return;
    expect(large.tick.read).toBe(small.tick.read);
    expect(small.tick.read).toBeLessThanOrEqual(40);
  });

  it("queue reads the open tickets it answers from, not the stored ones; next, a delivery and its alarm alike", () => {
    if (!counted(small.queue)) return;
    expect(small.queue.read).toBeLessThanOrEqual(OPEN.length + 15);
    for (const k of ["queue", "next", "show", "delivery", "alarm"] as const) expect((large[k].read as number) - (small[k].read as number), k).toBeLessThanOrEqual(5);
  });
});

describe("the managed instance", () => {
  const CFG = {
    flowee: 1,
    instance: { bot: { token: "TELEGRAM_BOT_TOKEN", webhookSecret: "TG_WEBHOOK_SECRET", username: "FloweeTestBot" }, publicUrl: "https://flowee.test", owner: "100", creators: ["100"] },
    workspaces: [],
  } as unknown as InstanceDoc;
  const stub = env.INSTANCE.get(env.INSTANCE.idFromName("rows-read"));
  const inside = <R>(fn: (s: Store) => R) => runInDurableObject(stub, (o: Instance) => fn(o.host.store));
  /** What the minute's tick asks of the instance: the active workspaces, the bot's profile (and its pruning). */
  const tick = () =>
    runInDurableObject(stub, async (o: Instance) => {
      await o.host.active(CFG);
      await o.host.setup(CFG);
    });
  const WORKSPACES = 300;

  it("an idle tick reads the same few rows however many workspaces, sessions, updates and invites are stored", async () => {
    installHooks();
    await tick();
    const small = await measure(inside, tick);
    const base = workspaces.workspaces.find((w) => w.id === "keyed");
    await inside((s) => {
      const now = Date.now();
      for (let i = 0; i < WORKSPACES; i++) s.exec("INSERT INTO workspaces (id, doc, owner) VALUES (?, ?, '100')", `w${i}`, JSON.stringify({ ...base, id: `w${i}` }));
      for (let i = 0; i < STORED; i++) {
        s.exec("INSERT INTO updates VALUES ('main', ?, ?)", i, now);
        s.exec("INSERT INTO sessions VALUES (?, '{}', ?)", `u${i}`, now);
        s.exec("INSERT INTO kv VALUES (?, ?)", `invite:${i}`, JSON.stringify({ ts: now }));
      }
    });
    // the registry is read once per object life (here: now)
    await runInDurableObject(stub, (o: Instance) => void Object.assign(o.host, { reg: undefined }));
    await tick();
    const large = await measure(inside, tick);
    report["instance tick"] = { "no workspace": small.read, [`${WORKSPACES} workspaces, +${STORED} stored per table`]: large.read };
    expect(small.scans).toEqual([]);
    expect(large.scans).toEqual([]);
    if (!counted(small)) return;
    expect(large.read).toBe(small.read);
    expect(small.read).toBeLessThanOrEqual(20);
  });
});
