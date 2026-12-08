import { beforeEach, describe, expect, it } from "vitest";
import type { FakeGitHub } from "./fake";
import { call, claim, inFlow, setup, wipe } from "./helpers";

let gh: FakeGitHub;
beforeEach(async () => {
  ({ gh } = setup());
  await wipe();
});

const ready = async () => (await call("dev1", "ready")).body;
const keyOf = async (n: number, role: string) => ((await ready()).ready as { n: number; role: string; key: string }[]).find((r) => r.n === n && r.role === role)?.key;

describe("GET /v1/ready", () => {
  it("lists every role's ready work in next's order, the claims with their expiry and the agents; no claim, no seen", async () => {
    gh.add({ number: 1, state_label: "ready" });
    gh.add({ number: 2, state_label: "ready for testing" });
    gh.add({ number: 3, state_label: "needs triage" });
    gh.add({ number: 4, state_label: "board review" });
    gh.add({ number: 5, state_label: "ready", body: "Depends on: #9" });
    gh.add({ number: 6, state_label: "ready" });
    gh.add({ number: 7, state_label: "back to development" });
    gh.add({ number: 8, state_label: "human review" });
    gh.add({ number: 9, state_label: "postponed" });
    const at = Date.now() - 3600e3;
    await claim(6, "dev1", "developer", at);
    const seen = () => inFlow((f) => f.rows("SELECT k, v FROM meta WHERE k LIKE 'seen:%'"));
    const before = await seen();
    const r = await ready();
    expect(r.ok).toBe(true);
    expect(r.source).toBe("tracker");
    expect(r.ready.map((x: { n: number; role: string; state: string }) => [x.role, x.n, x.state])).toEqual([
      ["board", 4, "board review"],
      ["board", 3, "needs triage"],
      ["developer", 7, "back to development"],
      ["developer", 1, "ready"],
      ["tester", 2, "ready for testing"],
    ]);
    expect(r.ready[3]).toMatchObject({ key: "flowee:shop:1:1", since: expect.any(String) });
    expect(r.held).toEqual([{ n: 6, role: "developer", agent: "dev1", touched: new Date(at).toISOString(), expires: new Date(at + 3 * 3600e3).toISOString() }]);
    expect(r.agents).toContainEqual({ name: "dev1", role: "developer", paused: false, holds: [6] });
    expect(r.agents).toContainEqual({ name: "owner", role: "owner", paused: false, holds: [] });
    expect(await seen()).toEqual(before);
    expect(await inFlow((f) => f.rows("SELECT n FROM claims"))).toEqual([{ n: 6 }]);
    // unchanged: the same keys
    expect((await ready()).ready).toEqual(r.ready);
  });
});

describe("the wake sequence", () => {
  it("handoff, fail, handoff: three different keys, each the one /v1/ready lists", async () => {
    gh.add({ number: 1, state_label: "ready" });
    expect((await call("dev1", "next", {})).body).not.toHaveProperty("wake");
    gh.commit("feat: a (#1)");
    const k1 = (await call("dev1", "handoff", { n: 1, comment: "done" })).body.wake;
    expect(k1).toEqual([{ role: "tester", n: 1, key: expect.any(String) }]);
    expect(await keyOf(1, "tester")).toBe(k1[0].key);
    await call("tester", "next", {});
    const c = gh.commit("fix: b (#1)");
    const k2 = (await call("tester", "fail", { n: 1, comment: "seen x, expected y", build: c })).body.wake;
    expect(k2).toEqual([{ role: "developer", n: 1, key: expect.any(String) }]);
    expect(await keyOf(1, "developer")).toBe(k2[0].key);
    await call("dev1", "next", {});
    gh.commit("fix: c (#1)");
    const k3 = (await call("dev1", "handoff", { n: 1, comment: "again" })).body.wake;
    expect(new Set([k1[0].key, k2[0].key, k3[0].key]).size).toBe(3);
  });

  it("a board release raises the board key", async () => {
    gh.add({ number: 1, state_label: "needs triage" });
    const a = await keyOf(1, "board");
    await call("board", "next", {});
    const b = (await call("board", "release", { n: 1 })).body.wake[0].key;
    expect(b).not.toBe(a);
    expect(await keyOf(1, "board")).toBe(b);
  });

  it("the reaper's expire and a silently dropped board claim raise the key", async () => {
    gh.add({ number: 1, state_label: "ready" });
    gh.add({ number: 2, state_label: "board review" });
    const a = await keyOf(1, "developer");
    const b = await keyOf(2, "board");
    await call("dev1", "next", {});
    const old = Date.now() - 4 * 3600e3;
    await claim(1, "dev1", "developer", old);
    await claim(2, "board", "board", old);
    await inFlow((f) => f.cron());
    expect(gh.label(1)).toEqual(["ready"]);
    expect(await keyOf(1, "developer")).not.toBe(a);
    expect(await keyOf(2, "board")).not.toBe(b);
  });

  it("a label set by hand gets a new key on first sight that stays", async () => {
    gh.add({ number: 1, state_label: "ready" });
    const a = await keyOf(1, "developer");
    gh.issues.get(1)!.labels = [{ name: "ready for testing" }];
    const b = await keyOf(1, "tester");
    expect(b).toBeDefined();
    expect(b).not.toBe(a);
    expect(await keyOf(1, "tester")).toBe(b);
  });
});

describe("wake in answers", () => {
  it("stuck wakes the board, triage a developer, a developer's release a developer", async () => {
    gh.add({ number: 1, state_label: "in development" });
    await claim(1, "dev1", "developer");
    expect((await call("dev1", "stuck", { n: 1, comment: "Which API?" })).body.wake).toEqual([{ role: "board", n: 1, key: expect.any(String) }]);
    gh.add({ number: 2, state_label: "needs triage" });
    await claim(2, "board", "board");
    expect((await call("board", "triage", { n: 2, comment: "Spec done." })).body.wake).toEqual([{ role: "developer", n: 2, key: expect.any(String) }]);
    gh.add({ number: 3, state_label: "in development" });
    await claim(3, "dev2", "developer");
    expect((await call("dev2", "release", { n: 3, comment: "Not mine." })).body.wake).toEqual([{ role: "developer", n: 3, key: expect.any(String) }]);
    // no state change, no claim dropped: no wake
    expect((await call("board", "spec", { n: 2, body: "new spec" })).body).not.toHaveProperty("wake");
  });

  it("a ticket waiting on an open dependency wakes nobody", async () => {
    gh.add({ number: 1, state_label: "needs triage", body: "## Acceptance\n- works\n\nDepends on: #2" });
    gh.add({ number: 2, state_label: "ready" });
    await claim(1, "board", "board");
    expect((await call("board", "triage", { n: 1, comment: "Spec done." })).body).toEqual({ ok: true, state: "ready", wake: [] });
  });
});
