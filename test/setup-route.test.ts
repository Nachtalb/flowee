// GET /setup (the deploy's last step) through the router with stand-in hosts: one entry per workspace whatever a
// workspace or the instance does.
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { Platform } from "../src/runtime/platform";
import { route } from "../src/runtime/router";
import workspaces from "./workspaces.json";

const answers: Record<string, () => Promise<Response>> = {
  shop: async () => {
    throw new Error("The object\n restarted");
  },
  other: async () => new Response("<!DOCTYPE html><title>Worker threw exception</title>", { status: 500 }),
  multi: async () => Response.json({ ok: false, error: "unsupported", message: "FLOWEE_MODE 'x' is not available." }, { status: 501 }),
};
const workspace = (id: string) => ({ fetch: () => (answers[id] ?? (async () => Response.json({ setup: "current" })))() });
const setup = async (p: object) => {
  const res = await route(new Request("https://flow.test/setup"), p as Platform);
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
};
const FAILED = {
  shop: { error: "The object restarted." },
  other: { error: "The workspace's setup answered no JSON: <!DOCTYPE html><title>Worker threw exception</title>." },
  multi: { error: "FLOWEE_MODE 'x' is not available." },
};

describe("GET /setup with a failing workspace", () => {
  it("standalone: an error entry for each workspace that throws or answers no setup, the others as ever", async () => {
    const r = await setup({ env, workspace });
    expect(r.status).toBe(200);
    expect(Object.keys(r.body)).toEqual(workspaces.workspaces.map((w) => w.id));
    expect(r.body).toMatchObject({ ...FAILED, viewer: { setup: "current" } });
  });

  it("managed: the same, and a failing instance setup is an entry too while the workspaces still run", async () => {
    const doc = { flowee: 1, instance: { bot: { token: "TELEGRAM_BOT_TOKEN", webhookSecret: "TG_WEBHOOK_SECRET" }, publicUrl: "https://flow.test", owner: "100" }, workspaces: [] };
    const menv = { ...env, FLOWEE_MODE: "managed", FLOWEE_CONFIG: JSON.stringify(doc) };
    const instance = (setup: () => Promise<Record<string, string>>) => () => ({ active: async () => ["shop", "other", "multi", "viewer"], setup });
    const down = await setup({ env: menv, workspace, instance: instance(async () => Promise.reject(new Error("Telegram refused setMyName: Too Many Requests"))) });
    expect(down).toEqual({ status: 200, body: { instance: { error: "Telegram refused setMyName: Too Many Requests." }, ...FAILED, viewer: { setup: "current" } } });
    const up = await setup({ env: menv, workspace, instance: instance(async () => ({ name: "current" })) });
    expect(up.body).toEqual({ instance: { name: "current" }, ...FAILED, viewer: { setup: "current" } });
  });
});
