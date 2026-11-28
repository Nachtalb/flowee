// The deploy workflow's checks (.github/workflows/deploy.yml), runnable locally:
//   bun scripts/deploy-check.ts ancestor <sha> [ref]   prints the full SHA when it is on ref's history (origin/main)
//   bun scripts/deploy-check.ts mask <document>         prints an ::add-mask:: line per scalar value, nothing else
//   bun scripts/deploy-check.ts version <document> <sha> fails unless <publicUrl>/version names that commit
import { plan } from "./deploy";

declare const Bun: {
  file(path: string): { text(): Promise<string> };
  spawnSync(cmd: string[], o?: { cwd?: string }): { exitCode: number; stdout: Uint8Array };
  sleep(ms: number): Promise<void>;
};
declare const process: { argv: string[]; exit(code: number): never };

export function git(cwd: string, ...a: string[]): { ok: boolean; out: string } {
  const r = Bun.spawnSync(["git", ...a], { cwd });
  return { ok: r.exitCode === 0, out: new TextDecoder().decode(r.stdout).trim() };
}

/** The full SHA of `commit` when it is on `ref`'s history, else the one sentence why not. */
export function ancestor(commit: string, ref = "origin/main", cwd = "."): { sha: string } | { error: string } {
  if (!/^[0-9a-f]{7,40}$/i.test(commit)) return { error: `${JSON.stringify(commit)} is not a commit SHA (7 to 40 hex digits).` };
  const r = git(cwd, "rev-parse", "--verify", "--quiet", `${commit}^{commit}`);
  if (!r.ok) return { error: `${commit} is not a known commit here (fetch the history first, or check the SHA).` };
  if (!git(cwd, "merge-base", "--is-ancestor", r.out, ref).ok) return { error: `${commit} is not on the history of ${ref}: only its commits are deployed.` };
  return { sha: r.out };
}

/** One ::add-mask:: line per distinct scalar value of the document (each line of a multi-line string). */
export function masks(doc: unknown): string[] {
  const out = new Set<string>();
  const walk = (v: unknown): void => {
    if (v === null || v === undefined) return;
    if (typeof v === "object") return void Object.values(v as object).forEach(walk);
    for (const line of String(v).split(/\r?\n/)) if (line.trim()) out.add(`::add-mask::${line.replaceAll("%", "%25")}`);
  };
  walk(doc);
  return [...out];
}

/** null when `<url>/version` names `sha` (its short commit a prefix of it, not dirty), else the sentence why not. */
export async function checkVersion(url: string, sha: string, f: typeof fetch = fetch): Promise<string | null> {
  let commit: unknown;
  try {
    const res = await f(`${url}/version`, { headers: { "user-agent": "flowee-deploy" } });
    commit = ((await res.json()) as { commit?: unknown }).commit;
  } catch (e) {
    return `/version did not answer with JSON (${(e as Error).name}).`;
  }
  if (typeof commit !== "string" || commit.length < 7 || !/^[0-9a-f]+$/.test(commit)) return `/version names commit ${JSON.stringify(commit)}, not a clean ${sha.slice(0, 12)}.`;
  return sha.startsWith(commit) ? null : `/version names commit ${commit}, not the deployed ${sha.slice(0, 12)}.`;
}

if ((import.meta as { main?: boolean }).main) {
  const [cmd, a, b] = process.argv.slice(2);
  const fail = (s: string): never => (console.error(s), process.exit(1));
  if (cmd === "ancestor" && a) {
    const r = ancestor(a, b);
    if ("error" in r) fail(r.error);
    else console.log(r.sha);
  } else if (cmd === "mask" && a) {
    for (const m of masks(JSON.parse(await Bun.file(a).text()))) console.log(m);
  } else if (cmd === "version" && a && b) {
    const p = plan(await Bun.file(a).text(), true);
    if ("problems" in p || !p.url) fail(`${a} names no publicUrl: nothing to check.`);
    else {
      // a new version may take a few seconds to reach every edge
      let err: string | null = null;
      for (let i = 0; i < 6; i++) {
        if (i) await Bun.sleep(5000);
        if (!(err = await checkVersion(p.url, b))) break;
      }
      if (err) fail(err);
      console.log(`/version names ${b.slice(0, 12)}.`);
    }
  } else fail("usage: bun scripts/deploy-check.ts ancestor <sha> [ref] | mask <document> | version <document> <sha>");
}
