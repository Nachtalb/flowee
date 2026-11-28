// scripts/deploy-check.ts: the deploy workflow's ancestor, masking and /version checks, on a scratch repository and
// a local stand-in of /version (never a live instance).
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { ancestor, checkVersion, git, masks } from "../../scripts/deploy-check";

describe("deploy-check", () => {
  const dir = mkdtempSync(join(tmpdir(), "flowee-deploy-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const g = (...a: string[]) => git(dir, "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...a);

  it("passes a commit on main and refuses one only on another branch or unknown", () => {
    g("init", "-q", "-b", "main");
    g("commit", "-q", "--allow-empty", "-m", "one");
    const one = g("rev-parse", "HEAD").out;
    g("commit", "-q", "--allow-empty", "-m", "two");
    g("checkout", "-q", "-b", "side");
    g("commit", "-q", "--allow-empty", "-m", "side");
    const side = g("rev-parse", "HEAD").out;
    expect(ancestor(one.slice(0, 7), "main", dir)).toEqual({ sha: one });
    expect(ancestor(side, "main", dir)).toEqual({ error: `${side} is not on the history of main: only its commits are deployed.` });
    expect(ancestor("0123456789abcdef0123456789abcdef01234567", "main", dir)).toHaveProperty("error", expect.stringContaining("is not a known commit"));
    expect(ancestor("main", "main", dir)).toHaveProperty("error", expect.stringContaining("is not a commit SHA"));
  });

  it("masks every scalar of the document and prints nothing else", () => {
    const doc = { flowee: 1, chat: { publicUrl: "https://bot.example.com", owner: 42, topics: true }, repos: ["acme/app", "acme/app"], note: "a\nb%c", none: null };
    expect(masks(doc)).toEqual(["::add-mask::1", "::add-mask::https://bot.example.com", "::add-mask::42", "::add-mask::true", "::add-mask::acme/app", "::add-mask::a", "::add-mask::b%25c"]);
  });

  it("checks /version against a stand-in", async () => {
    let commit = "c0c2022d3617";
    const s = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => Response.json({ ok: true, commit }) });
    const url = `http://127.0.0.1:${s.port}`;
    try {
      expect(await checkVersion(url, "c0c2022d3617aaaa")).toBeNull();
      expect(await checkVersion(url, "992365a0000")).toBe("/version names commit c0c2022d3617, not the deployed 992365a0000.");
      commit = "c0c2022d3617-dirty";
      expect(await checkVersion(url, "c0c2022d3617aaaa")).toContain("not a clean c0c2022d3617");
    } finally {
      await s.stop(true);
    }
  });
});
