// Flowee's own list of each repository's main-branch commits (table `commits`), filled from push deliveries, the
// client's reports and one compare per gap; the tested tag and a ticket's commits read it, never the branch history.
import type { Commit } from "../ports/tracker";
import { type Repo, SLOT } from "./repos";
import type { Flowee } from "./service";

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const s7 = (s: string) => s.slice(0, 7);
const waitKey = (repo: Repo) => `commits:wait:${repo.repo}`;
const metaOf = (f: Flowee, k: string) => f.rows<{ v: string }>("SELECT v FROM meta WHERE k = ?", k)[0]?.v;

/** The ticket a subject ends with in this repository (`commitTags` read backwards), null for none. */
export function ticketOf(f: Flowee, repo: Repo, subject: string): number | null {
  const sfx = f.flow.options.commitSuffix.trimEnd();
  const forms = [sfx];
  if (f.tracker.multi) forms.push(sfx.includes("#{n}") ? sfx.replace("#{n}", `${repo.alias}#{n}`) : sfx.replace("{n}", `${repo.alias}#{n}`));
  for (const form of forms) {
    const m = new RegExp(`${esc(form).replace("\\{n\\}", "(\\d+)")}$`).exec(subject.trimEnd());
    if (m) return f.tracker.id(repo, Number(m[1]));
  }
  return null;
}

export function add(f: Flowee, repo: Repo, commits: Commit[]) {
  for (const c of commits) f.db.exec("INSERT OR IGNORE INTO commits (slot, sha, subject, n) VALUES (?, ?, ?, ?)", repo.slot, c.sha, c.subject, ticketOf(f, repo, c.subject));
}

/** Shas of a ticket's commits, oldest first. */
export const listedOf = (f: Flowee, id: number) => f.rows<{ sha: string }>("SELECT sha FROM commits WHERE n = ? ORDER BY seq", id).map((r) => r.sha);

const tail = (f: Flowee, repo: Repo) => f.rows<{ sha: string }>("SELECT sha FROM commits WHERE slot = ? ORDER BY seq DESC LIMIT 1", repo.slot)[0];
export const listed = (f: Flowee, repo: Repo) => !!tail(f, repo);

/** Every row of the repository, oldest first. */
export const rowsOf = (f: Flowee, repo: Repo) => f.rows<{ sha: string; subject: string }>("SELECT sha, subject FROM commits WHERE slot = ? ORDER BY seq", repo.slot);

/** The rows after `sha`, null when `sha` is not listed. */
export function after(f: Flowee, repo: Repo, sha: string): Commit[] | null {
  const at = f.rows<{ seq: number }>("SELECT seq FROM commits WHERE slot = ? AND sha = ?", repo.slot, sha)[0];
  return at ? f.rows<{ sha: string; subject: string }>("SELECT sha, subject FROM commits WHERE slot = ? AND seq > ? ORDER BY seq", repo.slot, at.seq) : null;
}

/** A push event or a client's report: the branch is at `head`; `pushed` the commits it names. */
export async function record(f: Flowee, repo: Repo, head: string, pushed?: { before: string | null; commits: Commit[] }) {
  const t = tail(f, repo);
  const whole = !!pushed && pushed.commits.at(-1)?.sha === head;
  const known = whole ? pushed.commits : [];
  if (!t) return begin(f, repo, known);
  if (whole) {
    // a hand-over's report reaches back to the ticket's first commit, which may lie before the list's first row
    const rows = rowsOf(f, repo);
    const j = pushed.commits.findIndex((c) => c.sha === rows[0].sha);
    if (j > 0) {
      // `seq` is shared by every repository: the list is written again rather than numbered below its first row
      f.db.exec("DELETE FROM commits WHERE slot = ?", repo.slot);
      add(f, repo, [...pushed.commits.slice(0, j), ...rows]);
    }
  }
  if (f.rows("SELECT 1 FROM commits WHERE slot = ? AND sha = ?", repo.slot, head).length) return;
  const i = whole ? [pushed.before, ...pushed.commits.map((c) => c.sha)].indexOf(t.sha) : -1;
  if (i >= 0) return add(f, repo, pushed!.commits.slice(i));
  const cs = await repo.tracker.compare(t.sha, head);
  return cs ? add(f, repo, cs) : restart(f, repo, known, true);
}

/** What happened on the branch since the last row, in one compare. */
export async function catchUp(f: Flowee, repo: Repo) {
  const t = tail(f, repo);
  if (!t) return begin(f, repo, []);
  const cs = await repo.tracker.compare(t.sha, repo.branch);
  return cs ? add(f, repo, cs) : restart(f, repo, [], true);
}

/** The first list of a repository: from the tested tag when one compare reaches it, else from the head. */
export async function begin(f: Flowee, repo: Repo, known: Commit[]) {
  const tag = f.s.features.releases?.testedTag;
  const sha = tag && repo.tracker.tags ? await repo.tracker.tags.get(tag) : null;
  if (!sha) return restart(f, repo, known, false);
  // a range the tracker fails to compare (too large to diff) is one it cannot give: the list must still start
  const cs = await repo.tracker.compare(sha, known.at(-1)?.sha ?? repo.branch).catch((e) => (console.warn("commits", repo.repo, e), null));
  return cs ? add(f, repo, [{ sha, subject: "" }, ...cs]) : restart(f, repo, known, true);
}

/** The list starts again at `commits` (the head without them); the tag waits for the tickets being tested now. */
async function restart(f: Flowee, repo: Repo, commits: Commit[], notice: boolean) {
  if (!commits.length) {
    const head = await repo.tracker.tip(repo.branch);
    if (!head) return console.warn("commits", repo.repo, `no head of ${repo.branch} to start the list at`);
    commits = [head];
  }
  f.db.exec("DELETE FROM commits WHERE slot = ?", repo.slot);
  add(f, repo, commits);
  const tagged = !!f.s.features.releases?.testedTag;
  if (tagged) {
    const ids = (await f.events.openIssues())
      .filter((i) => Math.floor(i.n / SLOT) === repo.slot && f.flow.meta(f.stateOrNull(i) ?? f.flow.closed).untested)
      .map((i) => i.n);
    f.db.exec("INSERT OR REPLACE INTO meta VALUES (?, ?)", waitKey(repo), JSON.stringify(ids));
  }
  if (!notice) return;
  const name = f.tracker.multi ? `${repo.alias} (${repo.repo})` : repo.repo;
  const text = `The commits of ${name} before ${s7(commits[0].sha)} could not be read in one request (too many, or ${repo.branch} was rewritten): Flowee's list of them starts again there${tagged ? ", and the tested tag waits until the tickets being tested now are done" : ""}.`;
  await f.envoy?.notice?.(text).catch((e) => console.warn("commits notice", e));
}

/** True while a ticket remembered at the last restart is still untested; the list of them shrinks as they leave. */
export async function waiting(f: Flowee, repo: Repo): Promise<boolean> {
  const ids = JSON.parse(metaOf(f, waitKey(repo)) ?? "[]") as number[];
  if (!ids.length) return false;
  const left: number[] = [];
  for (const id of ids) {
    let st = f.flow.closed;
    try {
      st = f.stateOf(await f.tracker.issue(id));
    } catch {}
    if (f.flow.meta(st).untested) left.push(id);
  }
  if (left.length) f.db.exec("INSERT OR REPLACE INTO meta VALUES (?, ?)", waitKey(repo), JSON.stringify(left));
  else f.db.exec("DELETE FROM meta WHERE k = ?", waitKey(repo));
  return left.length > 0;
}
