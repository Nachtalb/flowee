// The agents API's rights (docs/api.md, "Rights"), every cell: credential × agent state × role × path, for the
// starting points trunk (with the samples extension: keyed) and pr-release (keyedpr), a document's agent (keyed2) and
// strict mode (strict). Each cell's outcome comes from expected(), the table in code; a refused cell changes nothing
// and makes no tracker call.
import { SELF } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import type { FakeGitHub } from "./fake";
import { FakeCode } from "./fake-code";
import { inFlow, setup, wipe } from "./helpers";

type Res = { status: number; body: Record<string, any> };
const KEYS: Record<string, string> = { keyed: "key-keyed", keyedpr: "key-keyedpr", keyed2: "key-keyed2", strict: "key-strict" };
const READ = new Set(["whoami", "queue", "show"]);
const BODY = { n: 1, comment: "x", text: "x", title: "t", body: "b" };

async function req(token: string | null, agent: string | undefined, method: string, path: string, ws: string, body?: unknown): Promise<Res> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (token) headers.authorization = `Bearer ${token}`;
  if (agent) headers["x-flowee-agent"] = agent;
  const res = await SELF.fetch(`https://flow.test/w/${ws}/v1/${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}

/** anon: no, a wrong, another workspace's or a removed agent's token; key / strict-key: the project key in project / per-agent mode; secret: an agent's own. */
type Cred = { label: string; token: string | null; agent?: string; kind: "anon" | "key" | "strict-key" | "secret"; state?: "none" | "known" | "unknown" | "paused" | "removed" | "renamed"; role?: string; as?: string };
type Path = { kind: "read" | "manage" | "command"; method: string; path: string; cmd?: string; body?: unknown };
type Outcome = "ok" | [number, string];

/** The rights table of docs/api.md. */
function expected(c: Cred, p: Path, may: Record<string, string[]>): Outcome {
  if (c.kind === "anon") return [401, "unauthorized"];
  if (p.kind === "read") return "ok";
  if (p.kind === "manage") return c.kind === "secret" ? [403, "project_key"] : "ok";
  if (c.kind === "strict-key") return p.cmd === "whoami" && c.state === "none" ? "ok" : [403, "per_agent"];
  if (c.state === "none") return p.cmd === "whoami" ? "ok" : [400, "no_agent"];
  if (c.state === "unknown" || c.state === "removed" || c.state === "renamed") return [403, "unknown_agent"];
  if (c.state === "paused") return [409, "agent_paused"];
  return may[c.role as string].includes(p.cmd as string) ? "ok" : [403, "wrong_role"];
}

const REFUSALS = ["unauthorized", "unknown_agent", "per_agent", "project_key", "wrong_role", "agent_paused", "no_agent"];

let fx: ReturnType<typeof setup>;
beforeEach(async () => {
  fx = setup();
  for (const w of Object.keys(KEYS)) await wipe(w);
});

const fake = (ws: string) => (fx as unknown as Record<string, FakeGitHub>)[ws];
const claims = (ws: string) => inFlow((f) => f.rows("SELECT * FROM claims ORDER BY n, instance"), ws);

/** What a refused request must leave alone: tickets (state, labels, comments), claims, the agents' table. */
async function snapshot(ws: string) {
  const gh = fake(ws);
  const tickets = [...gh.issues.values()].map((i) => [i.number, i.state, i.title, i.body, i.labels.map((l) => l.name), i.comments.length]);
  return JSON.stringify({ tickets, claims: await claims(ws), agents: (await req(KEYS[ws], undefined, "GET", "agents", ws)).body.agents });
}

async function matrix(ws: string) {
  const key = KEYS[ws];
  const strict = ws === "strict";
  const gh = fake(ws);
  if (ws === "keyedpr") new FakeCode(gh);
  const roles = (await req(key, undefined, "GET", "roles", ws)).body.roles as { name: string; commands: string[] }[];
  const may = Object.fromEntries(roles.map((r) => [r.name, r.commands]));
  const secrets: Record<string, string> = {};
  const add = async (role: string, name: string) => {
    const r = await req(key, undefined, "POST", "agents", ws, { role, name });
    expect(r.status, name).toBe(200);
    if (r.body.secret) secrets[name] = r.body.secret;
  };
  for (const { name: r } of roles) {
    for (const s of ["a", "p", "x", "o"]) await add(r, `${r}-${s}`);
    expect((await req(key, undefined, "PATCH", `agents/${r}-p`, ws, { paused: true })).status).toBe(200);
    expect((await req(key, undefined, "DELETE", `agents/${r}-x`, ws)).status).toBe(200);
    expect((await req(key, undefined, "PATCH", `agents/${r}-o`, ws, { name: `${r}-n` })).status).toBe(200);
  }
  // #1 held by a developer, #2 by the tester, #3 new: the role commands below name #1
  gh.add({ number: 1, state_label: "in development" });
  gh.add({ number: 2, state_label: "testing" });
  gh.add({ number: 3, state_label: "needs triage" });
  await inFlow((f) => {
    for (const [n, a, r] of [[1, "developer-a", "developer"], [2, "tester-a", "tester"]] as const) f.sql.exec("INSERT INTO claims VALUES (?, ?, ?, ?, ?)", n, a, r, Date.now(), Date.now());
  }, ws);

  const other = ws === "keyed" ? "key-keyed2" : "key-keyed";
  const creds: Cred[] = [
    { label: "no token", token: null, kind: "anon" },
    { label: "a wrong token", token: "nope", kind: "anon" },
    { label: "another workspace's key", token: other, kind: "anon" },
    { label: "another workspace's key + agent", token: other, agent: `${roles[0].name}-a`, kind: "anon" },
  ];
  const kk = strict ? "strict-key" : "key";
  creds.push({ label: "key", token: key, kind: kk, state: "none" }, { label: "key + unknown agent", token: key, agent: "ghost", kind: kk, state: "unknown" });
  for (const { name: r } of roles) {
    const other = roles.find((x) => x.name !== r)?.name as string;
    creds.push(
      { label: `key + ${r}-a`, token: key, agent: `${r}-a`, kind: kk, state: "known", role: r, as: `${r}-a` },
      { label: `key + paused ${r}-p`, token: key, agent: `${r}-p`, kind: kk, state: "paused", role: r },
      { label: `key + removed ${r}-x`, token: key, agent: `${r}-x`, kind: kk, state: "removed", role: r },
      { label: `key + renamed ${r}-o`, token: key, agent: `${r}-o`, kind: kk, state: "renamed", role: r },
    );
    if (strict)
      creds.push(
        { label: `${r}-a's secret`, token: secrets[`${r}-a`], kind: "secret", state: "known", role: r, as: `${r}-a` },
        { label: `${r}-a's secret naming ${other}-a`, token: secrets[`${r}-a`], agent: `${other}-a`, kind: "secret", state: "known", role: r, as: `${r}-a` },
        { label: `paused ${r}-p's secret`, token: secrets[`${r}-p`], kind: "secret", state: "paused", role: r },
        { label: `removed ${r}-x's secret`, token: secrets[`${r}-x`], kind: "anon" },
        { label: `renamed ${r}-o's secret`, token: secrets[`${r}-o`], kind: "secret", state: "known", role: r, as: `${r}-n` },
      );
  }
  if (ws === "keyed2")
    creds.push(
      { label: "the document agent's secret", token: "k2-board", kind: "secret", state: "known", role: "board", as: "board" },
      { label: "the document agent's secret naming developer-a", token: "k2-board", agent: "developer-a", kind: "secret", state: "known", role: "board", as: "board" },
      { label: "key + the document agent", token: key, agent: "board", kind: "key", state: "known", role: "board", as: "board" },
    );

  const commands = [...new Set(roles.flatMap((r) => r.commands))];
  const paths: Path[] = [
    { kind: "read", method: "GET", path: "roles" },
    { kind: "read", method: "GET", path: "agents" },
    { kind: "read", method: "GET", path: "agents/developer-a" },
    { kind: "read", method: "GET", path: "sync" },
    { kind: "read", method: "GET", path: "board" },
    { kind: "manage", method: "POST", path: "agents", body: { role: "developer", name: "made" } },
    { kind: "manage", method: "PATCH", path: "agents/developer-a", body: { name: "renamed" } },
    { kind: "manage", method: "PATCH", path: "agents/tester-a", body: { paused: true } },
    { kind: "manage", method: "DELETE", path: "agents/tester-a" },
    { kind: "read", method: "GET", path: "ready" },
    ...commands.map((cmd): Path => (READ.has(cmd) ? { kind: "command", method: "GET", path: cmd === "show" ? "show?n=1" : cmd, cmd } : { kind: "command", method: "POST", path: cmd, cmd, body: BODY })),
  ];

  const cells = creds.flatMap((c) => paths.map((p) => ({ c, p, want: expected(c, p, may) })));
  // every refusal first: each leaves the workspace exactly as it was
  let before = await snapshot(ws);
  let calls = gh.auth.length;
  for (const { c, p, want } of cells.filter((x) => x.want !== "ok")) {
    const r = await req(c.token, c.agent, p.method, p.path, ws, p.body);
    const [status, error] = want as [number, string];
    expect([r.status, r.body.error], `${c.label}: ${p.method} ${p.path}`).toEqual([status, error]);
    expect(gh.auth.length, `${c.label}: ${p.method} ${p.path} called the tracker`).toBe(calls);
    const after = await snapshot(ws);
    expect(after, `${c.label}: ${p.method} ${p.path} changed something`).toBe(before);
    before = after;
    calls = gh.auth.length;
  }
  // the allowed cells: never a permission refusal; reads and whoami answer in full
  for (const { c, p } of cells.filter((x) => x.want === "ok" && x.p.kind !== "manage")) {
    const r = await req(c.token, c.agent, p.method, p.path, ws, p.body);
    const at = `${c.label}: ${p.method} ${p.path} → ${r.status} ${r.body.error ?? ""} ${r.body.message ?? ""}`;
    expect(REFUSALS, at).not.toContain(r.body.error);
    expect(r.status, at).toBeLessThan(500);
    if (p.kind === "read") expect(r.body.ok, at).toBe(true);
    if (p.cmd === "whoami") expect(r.body, at).toEqual(c.as ? { ok: true, instance: c.as, role: c.role } : { ok: true, key: "project", secrets: strict ? "per-agent" : "project" });
  }
  // management, with each credential that may: create, rename, pause, remove
  let i = 0;
  for (const c of creds.filter((c) => expected(c, paths[5], may) === "ok")) {
    const name = `m${++i}`;
    expect((await req(c.token, c.agent, "POST", "agents", ws, { role: "tester", name })).body.agent, c.label).toMatchObject({ name, role: "tester" });
    expect((await req(c.token, c.agent, "PATCH", `agents/${name}`, ws, { name: `${name}b` })).body.agent, c.label).toMatchObject({ name: `${name}b` });
    expect((await req(c.token, c.agent, "PATCH", `agents/${name}b`, ws, { paused: true })).body.agent, c.label).toMatchObject({ paused: true });
    expect((await req(c.token, c.agent, "DELETE", `agents/${name}b`, ws)).body, c.label).toEqual({ ok: true, removed: `${name}b`, released: [] });
  }
  return cells.length;
}

describe("every cell of the rights table", () => {
  for (const ws of ["keyed", "keyedpr", "keyed2", "strict"])
    it(`${ws}: allowed cells act, refused ones answer the documented status and code and change nothing`, async () => {
      expect(await matrix(ws)).toBeGreaterThan(200);
    }, 120_000);
});

const as = (agent: string | undefined, method: string, path: string, body?: unknown, ws = "keyed", token = KEYS[ws]) => req(token, agent, method, path, ws, body);

describe("the cases", () => {
  it("a key of workspace A on B's paths is refused and reads nothing of B", async () => {
    await as(undefined, "POST", "agents", { role: "developer" }, "keyed2");
    fx.keyed2.add({ number: 1, state_label: "ready" });
    const before = await snapshot("keyed2");
    const calls = fx.keyed2.auth.length;
    for (const [m, p, b] of [["GET", "agents"], ["GET", "roles"], ["GET", "sync"], ["GET", "board"], ["GET", "ready"], ["GET", "show?n=1"], ["POST", "next", {}], ["POST", "agents", { role: "tester" }], ["DELETE", "agents/dev1"]] as const)
      expect((await req("key-keyed", "dev1", m, p, "keyed2", b)).status, p).toBe(401);
    expect(fx.keyed2.auth.length).toBe(calls);
    expect(await snapshot("keyed2")).toBe(before);
  });

  it("per-agent mode: the project key manages agents and answers whoami alone, every command (reads too) is per_agent", async () => {
    const r = await as(undefined, "POST", "agents", { role: "developer" }, "strict");
    fx.strict.add({ number: 1, state_label: "ready" });
    for (const [m, p] of [["POST", "next"], ["GET", "queue"], ["GET", "show?n=1"], ["GET", "whoami"]] as const)
      expect((await as("dev1", m, p, m === "POST" ? {} : undefined, "strict")).body.error, p).toBe("per_agent");
    expect((await as(undefined, "GET", "whoami", undefined, "strict")).body).toEqual({ ok: true, key: "project", secrets: "per-agent" });
    expect((await req(r.body.secret, undefined, "POST", "next", "strict", {})).body.ticket).toMatchObject({ n: 1, state: "in development" });
  });

  it("an agent's own secret naming another agent in X-Flowee-Agent acts as itself", async () => {
    const dev = (await as(undefined, "POST", "agents", { role: "developer" }, "strict")).body.secret;
    await as(undefined, "POST", "agents", { role: "board" }, "strict");
    fx.strict.add({ number: 1, state_label: "ready" });
    expect((await req(dev, "board", "GET", "whoami", "strict")).body).toEqual({ ok: true, instance: "dev1", role: "developer" });
    expect((await req(dev, "board", "POST", "escalate", "strict", { n: 1, comment: "x" })).body.error).toBe("wrong_role");
    expect((await req(dev, "board", "POST", "next", "strict", {})).body.ticket).toMatchObject({ n: 1 });
    expect((await claims("strict")).map((c) => c.instance)).toEqual(["dev1"]);
  });

  it("a paused agent: commands refused, its claim untouched, the agents' paths readable; resumed it resumes", async () => {
    await as(undefined, "POST", "agents", { role: "developer" });
    fx.keyed.add({ number: 1, state_label: "ready" });
    await as("dev1", "POST", "next", {});
    const touched = Date.now() - 60_000;
    await inFlow((f) => f.sql.exec("UPDATE claims SET touched = ?", touched), "keyed");
    await as(undefined, "PATCH", "agents/dev1", { paused: true });
    const before = await snapshot("keyed");
    for (const [m, p, b] of [["POST", "next", {}], ["POST", "heartbeat", { n: 1 }], ["POST", "release", { n: 1, comment: "x" }], ["GET", "whoami"], ["GET", "show?n=1"]] as const)
      expect((await as("dev1", m, p, b)).body.error, p).toBe("agent_paused");
    expect(await snapshot("keyed")).toBe(before);
    expect((await claims("keyed"))[0]).toMatchObject({ n: 1, instance: "dev1", touched });
    expect((await as("dev1", "GET", "roles")).status).toBe(200);
    expect((await as("dev1", "GET", "agents/dev1")).body.agent).toMatchObject({ paused: true, holds: [1] });
    await as(undefined, "PATCH", "agents/dev1", { paused: false });
    expect((await as("dev1", "POST", "next", {})).body.ticket).toMatchObject({ n: 1, resumed: true });
  });

  it("a paused agent's claim is not renewed: after the lease the reaper hands the ticket back", async () => {
    await as(undefined, "POST", "agents", { role: "developer" });
    fx.keyed.add({ number: 1, state_label: "ready" });
    await as("dev1", "POST", "next", {});
    await as(undefined, "PATCH", "agents/dev1", { paused: true });
    await inFlow(async (f) => {
      f.sql.exec("UPDATE claims SET touched = ?", Date.now() - 4 * 3600e3);
      await f.cron();
    }, "keyed");
    expect(fx.keyed.label(1)[0]).toBe("ready");
    expect(await claims("keyed")).toEqual([]);
  });

  it("a removed agent's claim goes back to the queue; a new agent of its name starts afresh", async () => {
    await as(undefined, "POST", "agents", { role: "developer" });
    fx.keyed.add({ number: 1, state_label: "ready" });
    await as("dev1", "POST", "next", {});
    expect((await as(undefined, "DELETE", "agents/dev1")).body.released).toEqual([1]);
    expect((await as("dev1", "POST", "next", {})).body.error).toBe("unknown_agent");
    await inFlow((f) => f.cron(), "keyed");
    expect(fx.keyed.label(1)[0]).toBe("ready");
    expect(fx.keyed.last(1)).toBe("Board: The claim of dev1 expired after 3 h without a heartbeat; the ticket is back in the queue.");
    expect((await as(undefined, "POST", "agents", { role: "developer", name: "dev1" })).status).toBe(200);
    expect((await as("dev1", "POST", "next", {})).body.ticket).toMatchObject({ n: 1, resumed: false });
  });

  it("the name of a removed agent still handing back its tickets is refused, for a new agent, a rename and a generated name alike", async () => {
    await inFlow(async (f) => {
      await f.agents.add("developer", "dev1", 0, false);
      await f.agents.add("tester", "tester", 0, false);
      f.sql.exec("INSERT INTO claims VALUES (1, 'dev1', 'developer', 1, 1)");
      f.agents.remove("dev1");
      for (const go of [() => f.agents.add("developer", "dev1", 0, false), async () => f.agents.change("tester", { name: "dev1" })])
        await expect(go()).rejects.toMatchObject({ status: 409, code: "name_taken", message: "'dev1' is still handing back its tickets; try again in a minute." });
      expect((await f.agents.add("developer", undefined, 0, false)).agent.name).toBe("dev2");
      expect(f.rows("SELECT instance FROM claims")).toEqual([{ instance: "dev1" }]);
    }, "keyed");
  });

  it("a renamed agent's old name is unknown; its claim follows the new name", async () => {
    await as(undefined, "POST", "agents", { role: "developer" });
    fx.keyed.add({ number: 1, state_label: "ready" });
    await as("dev1", "POST", "next", {});
    await as(undefined, "PATCH", "agents/dev1", { name: "ada" });
    expect((await as("dev1", "POST", "heartbeat", { n: 1 })).body.error).toBe("unknown_agent");
    expect((await claims("keyed")).map((c) => c.instance)).toEqual(["ada"]);
    expect((await as("ada", "POST", "heartbeat", { n: 1 })).status).toBe(200);
  });

  it("a role using another role's command on a ticket another agent holds is wrong_role and changes nothing", async () => {
    for (const role of ["developer", "tester", "board", "sampler"]) await as(undefined, "POST", "agents", { role });
    fx.keyed.add({ number: 1, state_label: "ready" });
    await as("dev1", "POST", "next", {});
    const before = await snapshot("keyed");
    for (const [who, cmd] of [["board", "handoff"], ["sampler", "handoff"], ["tester", "escalate"], ["sampler", "triage"], ["board", "found"], ["dev1", "pass"], ["dev1", "drop"]])
      expect((await as(who, "POST", cmd, { n: 1, comment: "x", paths: ["a"] })).body.error, `${who} ${cmd}`).toBe("wrong_role");
    expect((await as("tester", "POST", "handoff", { n: 1, comment: "x" })).body).toMatchObject({ error: "wrong_role", message: "Only a developer may use handoff." });
    expect(await snapshot("keyed")).toBe(before);
  });

  it("answer: only an agent of the owner role (the owner's path through the API); every other role is wrong_role", async () => {
    for (const role of ["developer", "tester", "board", "sampler", "owner"]) await as(undefined, "POST", "agents", { role });
    fx.keyed.add({ number: 1, state_label: "human review" });
    const before = await snapshot("keyed");
    for (const who of ["dev1", "tester", "board", "sampler"]) expect((await as(who, "POST", "answer", { n: 1, text: "blue" })).body.error, who).toBe("wrong_role");
    expect(await snapshot("keyed")).toBe(before);
    expect((await as("owner", "POST", "answer", { n: 1, text: "blue" })).body).toEqual({ ok: true, state: "needs triage", wake: [{ role: "board", n: 1, key: "flowee:keyed:1:1" }] });
    expect(fx.keyed.last(1)).toBe("Owner: blue");
  });
});
