// What only the GitHub adapter does with its optional capabilities; a tracker without one answers 501.
import { beforeEach, describe, expect, it } from "vitest";
import { GitHub } from "../src/adapters/tracker-github";
import { Fail } from "../src/core/errors";
import { capability, type Tracker } from "../src/ports/tracker";
import type { FakeGitHub } from "./fake";
import { FakeCode } from "./fake-code";
import { setup } from "./helpers";

let gh: FakeGitHub;
let code: FakeCode;
let t: GitHub;
beforeEach(() => {
  ({ gh } = setup());
  code = new FakeCode(gh);
  t = new GitHub({ repo: "acme/shop", token: "x", tokenName: "GITHUB_TOKEN" });
});

const refusal = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    return e instanceof Fail ? [e.status, e.code, e.message] : String(e);
  }
  return "no refusal";
};

describe("GitHub capabilities (the shared cases are in tracker-contract.test.ts)", () => {
  it("a merge GitHub refuses names its status; a tag moves by PATCHing its ref", async () => {
    gh.commit("feat: base");
    code.push("flowee/7");
    const p = await t.pulls.create("flowee/7", "main", "Thing (#7)", "Closes #7");
    await t.pulls.merge(p.number, "squash", "feat: thing (#7)");
    expect(await refusal(t.pulls.merge(p.number, "merge"))).toEqual([
      409,
      "not_mergeable",
      `GitHub refused to merge pull request #${p.number} (405): it is not mergeable or its head moved.`,
    ]);
    const a = gh.commit("feat: a (#1)");
    await t.tags.move("tested", a);
    await t.tags.move("tested", gh.commit("feat: b (#2)"));
    expect(gh.writes.filter((w) => w.includes("/git/refs"))).toEqual(["POST /repos/acme/shop/git/refs", "PATCH /repos/acme/shop/git/refs/tags/tested"]);
  });

  it("prereleases count only when asked for, in one newest-first list with the releases; drafts never", async () => {
    const a = gh.commit("feat: a (#1)");
    for (const v of ["1.0.0", "latest", "1.1.0", "draft"]) code.publish(v, a);
    code.releases.find((r) => r.name === "latest")!.prerelease = true;
    Object.assign(code.releases[0], { draft: true, prerelease: true });
    expect((await t.releases.recent()).map((r) => r.tag)).toEqual(["1.1.0", "1.0.0"]);
    expect((await t.releases.recent(false)).map((r) => r.tag)).toEqual(["1.1.0", "1.0.0"]);
    expect((await t.releases.recent(true)).map((r) => r.tag)).toEqual(["1.1.0", "latest", "1.0.0"]);
    for (let i = 0; i < 12; i++) code.publish(`2.${i}.0`, a);
    for (const r of code.releases.slice(0, 12)) r.prerelease = true;
    expect(await t.releases.recent(true)).toHaveLength(10);
    expect((await t.releases.recent()).map((r) => r.tag)).toEqual(["1.1.0", "1.0.0"]);
  });

  it("with tags only those releases count, however many others are newer; a prerelease or a draft among them as without", async () => {
    const a = gh.commit("feat: a (#1)");
    for (const v of ["1.0.0", "latest", "files"]) code.publish(v, a);
    for (const v of ["latest", "files"]) code.releases.find((r) => r.name === v)!.prerelease = true;
    expect((await t.releases.recent(true)).map((r) => r.tag)).toEqual(["files", "latest", "1.0.0"]);
    expect((await t.releases.recent(true, [])).map((r) => r.tag)).toEqual(["files", "latest", "1.0.0"]);
    expect((await t.releases.recent(true, ["latest"])).map((r) => r.tag)).toEqual(["latest"]);
    expect(await t.releases.recent(false, ["latest"])).toEqual([]);
    expect(await t.releases.recent(true, ["absent"])).toEqual([]);
    for (let i = 0; i < 30; i++) code.publish(`side-${i}`, a);
    expect((await t.releases.recent(true)).map((r) => r.tag)).not.toContain("latest");
    expect((await t.releases.recent(true, ["latest"]))[0]).toMatchObject({ tag: "latest", name: "latest", sha: a });
    // newest created first, whatever the order they are listed in
    code.releases.find((r) => r.name === "latest")!.created_at = "2026-11-22T00:00:00Z";
    expect((await t.releases.recent(true, ["1.0.0", "latest", "1.0.0"])).map((r) => r.tag)).toEqual(["latest", "1.0.0"]);
    code.releases.find((r) => r.name === "latest")!.draft = true;
    expect((await t.releases.recent(true, ["1.0.0", "latest"])).map((r) => r.tag)).toEqual(["1.0.0"]);
  });

  it("a tracker without a capability answers 501 unsupported", async () => {
    const bare = { ...t, pulls: undefined } as unknown as Tracker;
    expect(await refusal(Promise.resolve().then(() => capability(bare, "pulls")))).toEqual([501, "unsupported", "The tracker does not support pull requests."]);
    expect(capability(t, "tags")).toBe(t.tags);
  });
});
