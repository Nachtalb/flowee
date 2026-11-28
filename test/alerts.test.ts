// Feature securityAlertTickets: every open Dependabot alert becomes one ticket in the first state, found again by
// its marker; the slow check runs every checkHours; a token without the permission is said once. Fakes only.
import { beforeEach, describe, expect, it } from "vitest";
import { GitHub } from "../src/adapters/tracker-github";
import { fileAlertTickets } from "../src/core/code";
import { Fail } from "../src/core/errors";
import type { FakeGitHub, FakeTelegram } from "./fake";
import { FakeAlerts } from "./fake-code";
import { deliver, FakeHooks, GH, installHooks } from "./fake-hooks";
import { type F, inFlow, inObject } from "./helpers";

let gh: FakeGitHub;
let tg: FakeTelegram;
let alerts: FakeAlerts;
let hooks: FakeHooks;
let paths: string[];
let T = Date.UTC(2026, 10, 23, 7, 0, 0);
const HOUR = 3600e3;
const clock = { now: () => T, wake: async () => {} };
const run = <R>(fn: (f: F) => R | Promise<R>) =>
  inFlow((f) => {
    f.clock = clock;
    return fn(f);
  }, "alerts");
/** The slow check of every repository (what the cron's housekeeping calls). */
const check = () => run((f) => fileAlertTickets(f));
const reads = () => gh.auth.length;
const tickets = () => [...gh.issues.values()];
const notices = () => tg.calls.filter((c) => c.method.startsWith("send") && JSON.stringify(c.params).includes("Security alerts of")).length;

beforeEach(async () => {
  const fx = installHooks();
  gh = fx.alerts;
  tg = fx.tg;
  hooks = new FakeHooks(gh);
  alerts = new FakeAlerts(gh);
  paths = [];
  const h = gh.handle.bind(gh);
  gh.handle = (req: Request) => (paths.push(`${req.method} ${new URL(req.url).pathname}`), h(req));
  T = Date.UTC(2026, 10, 23, 7, 0, 0);
  await inObject((o) => {
    for (const t of ["claims", "inbox", "messages", "meta", "mirror", "deliveries", "hook_events", "entered"]) o.host.store.exec(`DELETE FROM ${t}`);
    o.host.reset();
  }, "alerts");
});

describe("the GitHub adapter's Dependabot alerts", () => {
  it("lists every open alert over the cursor pages of the Link header, reads one, and says forbidden without the permission", async () => {
    for (let i = 0; i < 130; i++) alerts.add();
    alerts.add({ state: "dismissed" });
    const a = new GitHub({ repo: "acme/alerts", token: "t", tokenName: "T" }).alerts;
    const open = await a.open();
    expect(open).toHaveLength(130);
    expect(open[0]).toEqual({
      number: 1,
      state: "open",
      package: "pkg1",
      ecosystem: "npm",
      manifest: "package-lock.json",
      severity: "high",
      summary: "Prototype pollution in pkg1",
      advisory: "GHSA-aaaa-bbbb-0001",
      patched: "2.0.0",
      url: "https://github.com/acme/alerts/security/dependabot/1",
    });
    expect((await a.get(131)).state).toBe("dismissed");
    await expect(a.get(999)).rejects.toMatchObject({ code: "not_found" });
    alerts.allowed = false;
    const e = await a.open().catch((x) => x);
    expect(e).toBeInstanceOf(Fail);
    expect(e.code).toBe("forbidden");
    expect(e.message).toContain("Dependabot alerts: Read-only");
  });
});

describe("security alert tickets on the slow check", () => {
  it("files one bug ticket per open alert in the first state, with its marker; nothing before checkHours", async () => {
    alerts.add({ name: "lodash", severity: "critical" });
    alerts.add({ name: "left-pad", patched: null });
    alerts.add({ state: "dismissed" });
    await check();
    expect(tickets().map((i) => [i.title, i.labels.map((l) => l.name)])).toEqual([
      ["security: lodash (critical): Prototype pollution in lodash (alert #1)", ["needs triage", "bug"]],
      ["security: left-pad (high): Prototype pollution in left-pad (alert #2)", ["needs triage", "bug"]],
    ]);
    expect(tickets()[1].body).toContain("Security alert: #2\n\nhttps://github.com/acme/alerts/security/dependabot/2");
    expect(tickets()[1].body).toContain("- Fixed in: no fixed version yet");
    // a new alert waits for the next check, hours later: no call before
    alerts.add({ name: "qs" });
    const before = reads();
    T += 5 * HOUR;
    await check();
    expect(reads()).toBe(before);
    T += HOUR;
    await check();
    expect(tickets().map((i) => i.title)).toEqual([expect.stringContaining("alert #1"), expect.stringContaining("alert #2"), expect.stringContaining("alert #4")]);
  });

  it("never files twice: the store, or an open ticket's marker when the store lost it; a fixed or dismissed alert leaves its closed ticket closed", async () => {
    alerts.add();
    alerts.add();
    await check();
    expect(tickets()).toHaveLength(2);
    // the store forgets: the open tickets' markers find them again
    await run((f) => f.db.exec("DELETE FROM meta WHERE k LIKE 'alert:%' OR k LIKE 'alerts:%'"));
    await check();
    expect(tickets()).toHaveLength(2);
    // the ticket of #1 is done and closed; the alert is fixed, then reopened by GitHub: nothing reopens or refiles
    gh.issues.get(1)!.state = "closed";
    alerts.alerts[0].state = "fixed";
    T += 6 * HOUR;
    await check();
    alerts.alerts[0].state = "open";
    const writes = gh.writes.length;
    T += 6 * HOUR;
    await check();
    expect(tickets()).toHaveLength(2);
    expect(gh.issues.get(1)!.state).toBe("closed");
    expect(gh.writes.length).toBe(writes);
  });

  it("a token without the permission: the owner is told once, not on every check; it files once the token may", async () => {
    alerts.add();
    alerts.allowed = false;
    await check();
    expect(notices()).toBe(1);
    expect(JSON.stringify(tg.calls.at(-1)?.params)).toContain("Dependabot alerts: Read-only");
    T += 6 * HOUR;
    await check();
    expect(notices()).toBe(1);
    expect(tickets()).toHaveLength(0);
    alerts.allowed = true;
    T += 6 * HOUR;
    await check();
    expect(tickets()).toHaveLength(1);
  });

  it("is off by default: a workspace without the switch never reads the alerts", async () => {
    const { resolve } = await import("../src/core/features");
    expect(resolve({}).securityAlertTickets).toBeUndefined();
    expect(resolve({ securityAlertTickets: true }).securityAlertTickets).toEqual({ labels: ["bug"], checkHours: 6 });
  });
});

describe("security alert tickets on deliveries", () => {
  const secret = () => run((f) => f.events.secret(f.tracker.list[0]) as Promise<string>);
  const alarm = () => run((f) => f.cron(false));
  const alertReads = () => paths.filter((p) => p.includes("/dependabot/alerts"));

  it("a signed dependabot_alert delivery files the alert's ticket from one alert read; a redelivery, another delivery, dismissed or fixed file nothing", async () => {
    await run((f) => f.cron());
    expect(hooks.hooks[0].events).toContain("dependabot_alert");
    const s = await secret();
    alerts.add({ name: "lodash" });
    paths = [];
    const first = await deliver("alerts", "alerts", "dependabot_alert", GH.alert("acme/alerts", 1), s);
    expect(first.status).toBe(200);
    await alarm();
    expect(tickets().map((i) => i.title)).toEqual(["security: lodash (high): Prototype pollution in lodash (alert #1)"]);
    expect(alertReads()).toEqual(["GET /repos/acme/alerts/dependabot/alerts/1"]);
    // the same delivery again, a reopened alert, then dismissed and fixed ones: no read, no ticket, no reopening
    expect((await deliver("alerts", "alerts", "dependabot_alert", GH.alert("acme/alerts", 1), s, { id: first.id })).status).toBe(200);
    gh.issues.get(1)!.state = "closed";
    for (const action of ["reopened", "auto_reopened", "dismissed", "fixed", "auto_dismissed"]) await deliver("alerts", "alerts", "dependabot_alert", GH.alert("acme/alerts", 1, action), s);
    await alarm();
    expect(tickets()).toHaveLength(1);
    expect(gh.issues.get(1)!.state).toBe("closed");
    expect(alertReads()).toHaveLength(1);
    // a dismissed alert's creation arriving late files nothing: the re-read says it is not open
    alerts.add({ state: "dismissed" });
    await deliver("alerts", "alerts", "dependabot_alert", GH.alert("acme/alerts", 2), s);
    await alarm();
    expect(tickets()).toHaveLength(1);
  });

  it("a hook registered before the event existed is registered again with dependabot_alert", async () => {
    await run((f) => f.cron());
    hooks.hooks[0].events = hooks.hooks[0].events.filter((e) => e !== "dependabot_alert");
    await run((f) => {
      const k = "hooks:config";
      const w = JSON.parse(f.rows<{ v: string }>("SELECT v FROM meta WHERE k = ?", k)[0].v) as { o: string; r: string[][] };
      f.db.exec("INSERT OR REPLACE INTO meta VALUES (?, ?)", k, JSON.stringify({ ...w, r: w.r.map((x) => x.slice(0, 2)) }));
    });
    await run((f) => f.cron());
    expect(hooks.hooks).toHaveLength(1);
    expect(hooks.hooks[0].events).toContain("dependabot_alert");
  });
});
