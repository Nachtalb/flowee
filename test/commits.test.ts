// Flowee's own list of the main branch's commits (src/core/commits.ts): filled from pushes, reports and one compare
// per gap; the tested tag and a ticket's commits read it and never the commit listing.
import { beforeEach, describe, expect, it } from "vitest";
import { begin, catchUp, listedOf, rowsOf } from "../src/core/commits";
import { moveTestedTag } from "../src/core/code";
import type { FakeGitHub, FakeTelegram } from "./fake";
import { FakeCode } from "./fake-code";
import { call, claim, type F, inFlow, setup, wipe } from "./helpers";

let gh: FakeGitHub;
let shop: FakeGitHub;
let tg: FakeTelegram;
let code: FakeCode;
let notes: string[];

beforeEach(async () => {
  ({ viewer: gh, gh: shop, tg } = setup());
  code = new FakeCode(gh);
  gh.refuseListing = true;
  notes = [];
  await wipe("viewer");
});

/** Runs fn in the workspace with the owner's notices collected. */
const run = <R>(fn: (f: F) => R | Promise<R>) =>
  inFlow(async (f) => {
    const envoy = f.envoy;
    f.envoy = { notice: async (t: string) => void notes.push(t) } as unknown as F["envoy"];
    try {
      return await fn(f);
    } finally {
      f.envoy = envoy;
    }
  }, "viewer");
const repo = (f: F) => f.tracker.list[0];
const commit = (m: string) => {
  const sha = gh.commit(m);
  code.green(sha);
  return sha;
};

describe("the commit list", () => {
  it("starts from the tested tag with one compare, or at the head without a tag", async () => {
    const start = commit("chore: start");
    code.tags.set("tested", start);
    const a = commit("feat: a (#1)");
    await run(async (f) => {
      const before = gh.compares;
      await begin(f, repo(f), []);
      expect(gh.compares - before).toBe(1);
      expect(rowsOf(f, repo(f)).map((r) => r.sha)).toEqual([start, a]);
      expect(listedOf(f, 1)).toEqual([a]);
    });
    await wipe("viewer");
    code.tags.delete("tested");
    await run(async (f) => {
      await begin(f, repo(f), []);
      expect(rowsOf(f, repo(f)).map((r) => r.sha)).toEqual([a]);
    });
  });

  it("a push no delivery brought is filled by exactly one compare", async () => {
    code.tags.set("tested", commit("chore: start"));
    await run((f) => begin(f, repo(f), []));
    const b = commit("feat: b (#2)");
    const c = commit("fix: c (#2)");
    await run(async (f) => {
      const before = gh.compares;
      await catchUp(f, repo(f));
      expect(gh.compares - before).toBe(1);
      expect(listedOf(f, 2)).toEqual([b, c]);
    });
  });

  it("without the commit listing the tag moves and show answers a ticket's commits", async () => {
    gh.add({ number: 1, state: "closed" });
    code.tags.set("tested", commit("chore: start"));
    const a = commit("feat: a (#1)");
    await inFlow((f) => f.cron(), "viewer");
    expect(code.tags.get("tested")).toBe(a);
    const s = await call("dev1", "show?n=1", undefined, undefined, "p");
    expect(s.body.commits).toEqual([a]);
  });

  it("a gap one compare cannot give and a force push restart the list once each; the tag waits for the tickets in test", async () => {
    gh.add({ number: 1, state: "closed" });
    gh.add({ number: 2, state_label: "ready for testing" });
    code.tags.set("tested", commit("chore: start"));
    await run((f) => begin(f, repo(f), []));
    for (let i = 0; i < 251; i++) commit(`feat: x${i} (#1)`);
    const head = gh.main.at(-1)!.sha;
    await run(async (f) => {
      await catchUp(f, repo(f));
      expect(rowsOf(f, repo(f)).map((r) => r.sha)).toEqual([head]);
      await moveTestedTag(f);
    });
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain("could not be read in one request");
    expect(notes[0]).toContain("the tested tag waits");
    expect(code.tags.get("tested")).not.toBe(head);
    gh.issues.get(2)!.state = "closed";
    await run((f) => moveTestedTag(f));
    expect(code.tags.get("tested")).toBe(head);
    // main rewritten: the last listed commit is gone
    const [y] = gh.rewrite(3, "feat: y (#1)");
    code.green(y);
    await run(async (f) => {
      await catchUp(f, repo(f));
      expect(rowsOf(f, repo(f)).map((r) => r.sha)).toEqual([y]);
    });
    expect(notes).toHaveLength(2);
  });

  it("a workspace without webhooks: the client's report and handoff's pushed fill the list", async () => {
    const before = commit("chore: start");
    const a = commit("feat: a (#1)");
    const r = await call("dev1", "pushed", { origin: "git@github.com:acme/viewer.git", before, commits: [{ sha: a, subject: "feat: a (#1)" }] }, undefined, "p");
    expect(r.body).toEqual({ ok: true, recorded: 1 });
    await run((f) => expect(listedOf(f, 1)).toEqual([a]));
    const bad = await call("dev1", "pushed", { before: "x", commits: [] }, undefined, "p");
    expect(bad.status).toBe(400);
    gh.add({ number: 2, state_label: "in development" });
    const b = commit("feat: b (#2)");
    await call("dev1", "handoff", { n: 2, comment: "done", pushed: { before: a, commits: [{ sha: b, subject: "feat: b (#2)" }] } }, undefined, "p");
    await run((f) => expect(listedOf(f, 2)).toEqual([b]));
  });

  it("a failing tag move never throws and tells the owner once until a move works", async () => {
    gh.add({ number: 1, state: "closed" });
    code.tags.set("tested", commit("chore: start"));
    commit("feat: a (#1)");
    gh.fail = (m, p) => (m === "PATCH" && p.includes("/git/refs/tags/") ? 500 : undefined);
    await run((f) => moveTestedTag(f));
    await run((f) => moveTestedTag(f));
    expect(notes.filter((n) => n.startsWith("The tested tag of acme/viewer could not be moved"))).toHaveLength(1);
  });

  it("a pass whose tag move fails still answers 200 and closes the ticket; two such passes tell the owner once", async () => {
    code.tags.set("tested", commit("chore: start"));
    commit("fix: tidy");
    gh.fail = (m, p) => (m === "PATCH" && p.includes("/git/refs/tags/") ? 500 : undefined);
    const told = () => tg.calls.filter((c) => JSON.stringify(c.params).includes("could not be moved")).length;
    for (const n of [1, 2]) {
      gh.add({ number: n, state_label: "testing" });
      await claim(n, "tester", "tester", Date.now(), "viewer");
      const head = code.push(`flowee/${n}`);
      code.green(head);
      code.pr(`flowee/${n}`, `Thing (#${n})`);
      const r = await call("tester", "pass", { n, comment: "ok", build: head, gates: { sha: head, ok: true } }, undefined, "p");
      expect(r.status).toBe(200);
      expect(r.body).toMatchObject({ ok: true, state: "closed" });
      expect(gh.issues.get(n)!.state).toBe("closed");
    }
    expect(told()).toBe(1);
  });

  it("a hand-over's report reaching before the list's first commit adds the ticket's earlier commits", async () => {
    await wipe();
    shop.add({ number: 3, state_label: "in development" });
    await claim(3, "dev1", "developer");
    const base = shop.commit("chore: base");
    const a = shop.commit("feat: a (#3)");
    const o = shop.commit("chore: other");
    const h = shop.commit("fix: b (#3)");
    // the list starts at the head, with its subject
    await inFlow(async (f) => {
      await begin(f, f.tracker.list[0], []);
      expect(rowsOf(f, f.tracker.list[0])).toEqual([{ sha: h, subject: "fix: b (#3)" }]);
    });
    const pushed = { before: base, commits: shop.main.slice(1).map((c) => ({ sha: c.sha, subject: c.message })) };
    expect(pushed.commits.map((c) => c.sha)).toEqual([a, o, h]);
    const r = await call("dev1", "handoff", { n: 3, comment: "done", pushed });
    expect(r.body).toEqual({ ok: true, state: "ready for testing", commits: [a, h], wake: [{ role: "tester", n: 3, key: "flowee:shop:3:1" }] });
    expect((await call("tester", "show?n=3")).body.commits).toEqual([a, h]);
    expect(await inFlow((f) => rowsOf(f, f.tracker.list[0]).map((x) => x.sha))).toEqual([a, o, h]);
  });
});
