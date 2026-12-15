// Storage schema of one workspace (SQLite). Append a new entry to change it; never edit a shipped one.
import type { Store } from "../ports/store";

export const MIGRATIONS = [
  `CREATE TABLE claims (n INTEGER PRIMARY KEY, instance TEXT NOT NULL, role TEXT NOT NULL, since INTEGER NOT NULL, touched INTEGER NOT NULL);
CREATE TABLE origins (n INTEGER PRIMARY KEY, origin TEXT NOT NULL, instance TEXT NOT NULL, ts INTEGER NOT NULL);
CREATE TABLE handed (n INTEGER NOT NULL, sha TEXT NOT NULL, PRIMARY KEY (n, sha));
CREATE TABLE answers (id INTEGER PRIMARY KEY AUTOINCREMENT, n INTEGER NOT NULL, ts INTEGER NOT NULL, text TEXT NOT NULL, via TEXT NOT NULL);
CREATE TABLE entered (n INTEGER PRIMARY KEY, state TEXT NOT NULL, ts INTEGER NOT NULL);
CREATE TABLE inbox (n INTEGER PRIMARY KEY, comment_id INTEGER, kind TEXT NOT NULL, card TEXT NOT NULL, title TEXT NOT NULL, url TEXT NOT NULL, status TEXT NOT NULL, ts INTEGER NOT NULL, skip_seq INTEGER NOT NULL DEFAULT 0, answered_at INTEGER);
CREATE TABLE messages (message_id INTEGER PRIMARY KEY, n INTEGER NOT NULL, kind TEXT NOT NULL, html TEXT, open INTEGER NOT NULL DEFAULT 0);
CREATE TABLE idem (key TEXT NOT NULL, caller TEXT NOT NULL, status INTEGER NOT NULL, body TEXT NOT NULL, ts INTEGER NOT NULL, PRIMARY KEY (key, caller));
CREATE TABLE updates (update_id INTEGER PRIMARY KEY, ts INTEGER NOT NULL);
CREATE TABLE meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
CREATE TABLE postponed (n INTEGER PRIMARY KEY, comment_id INTEGER, card TEXT NOT NULL, title TEXT NOT NULL, url TEXT NOT NULL, since INTEGER NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE albums (group_id TEXT NOT NULL, msg TEXT NOT NULL, ts INTEGER NOT NULL);`,
  `CREATE TABLE mirror (n INTEGER PRIMARY KEY, issue TEXT NOT NULL);
CREATE TABLE deliveries (id TEXT PRIMARY KEY, ts INTEGER NOT NULL);
CREATE TABLE hook_events (id INTEGER PRIMARY KEY AUTOINCREMENT, slot INTEGER NOT NULL, event TEXT NOT NULL);`,
  // who answered a card in a group or topic: the first answer wins
  "ALTER TABLE inbox ADD COLUMN answered_by TEXT;",
  // the terminal conversation (src/adapters/chat-tui.ts): what it shows, its event log, handled frames, uploads
  `CREATE TABLE tui_messages (id INTEGER PRIMARY KEY, ord INTEGER NOT NULL, msg TEXT NOT NULL);
CREATE TABLE tui_log (seq INTEGER PRIMARY KEY, ev TEXT NOT NULL);
CREATE TABLE tui_frames (id TEXT PRIMARY KEY, ts INTEGER NOT NULL);
CREATE TABLE tui_files (id TEXT PRIMARY KEY, data TEXT NOT NULL, ts INTEGER NOT NULL);
CREATE TABLE tui_state (k TEXT PRIMARY KEY, v TEXT NOT NULL);`,
  // agents created with the project key (src/core/agents.ts); `secret`: the SHA-256 hex of an own secret (strict mode)
  "CREATE TABLE agents (name TEXT PRIMARY KEY, role TEXT NOT NULL, paused INTEGER NOT NULL DEFAULT 0, secret TEXT, created INTEGER NOT NULL);",
  // rows read are billed: the pruning by age, a ticket's answers, the inbox by status and the open tickets of the
  // mirror read what they find, not the whole table (docs/webhooks.md, "Storage rows read")
  `CREATE INDEX idem_ts ON idem (ts);
CREATE INDEX updates_ts ON updates (ts);
CREATE INDEX deliveries_ts ON deliveries (ts);
CREATE INDEX tui_frames_ts ON tui_frames (ts);
CREATE INDEX tui_files_ts ON tui_files (ts);
CREATE INDEX answers_n ON answers (n);
CREATE INDEX answers_ts ON answers (ts);
CREATE INDEX inbox_status ON inbox (status, ts);
CREATE INDEX mirror_open ON mirror (n) WHERE json_extract(issue, '$.open');`,
  // the wake sequence per ticket: `seq` goes up each time it becomes ready again (GET /v1/ready, `wake`)
  "CREATE TABLE wakes (n INTEGER PRIMARY KEY, state TEXT NOT NULL, seq INTEGER NOT NULL);",
  // the main branch's commits per repository slot, in order (src/core/commits.ts); `n`: the ticket the subject names
  `CREATE TABLE commits (seq INTEGER PRIMARY KEY AUTOINCREMENT, slot INTEGER NOT NULL, sha TEXT NOT NULL, subject TEXT NOT NULL, n INTEGER, UNIQUE (slot, sha));
CREATE INDEX commits_n ON commits (n);`,
];

export const TABLES = ["claims", "origins", "handed", "answers", "entered", "inbox", "messages", "idem", "updates", "meta", "postponed", "albums", "mirror", "deliveries", "hook_events", "tui_messages", "tui_log", "tui_frames", "tui_files", "tui_state", "agents", "wakes", "commits"];

export function migrate(db: Store) {
  db.exec("CREATE TABLE IF NOT EXISTS _migrations (v INTEGER NOT NULL)");
  const done = db.rows<{ v: number }>("SELECT count(*) AS v FROM _migrations")[0].v;
  MIGRATIONS.slice(done).forEach((m, i) => {
    db.exec(m);
    db.exec("INSERT INTO _migrations VALUES (?)", done + i + 1);
  });
}
