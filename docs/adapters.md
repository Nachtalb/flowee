# Ports and adapters

The core (`src/core`) and the envoy (`src/envoy`) talk to the world only through the ports in `src/ports`.
Adapters (`src/adapters`) implement them; `src/adapters/workspace-host.ts` (`build()`) wires a workspace's
document to its adapters. `test/boundary.test.ts` fails when a layer imports across these lines.
Below the hosts is the runtime boundary (`src/runtime/platform.ts`): the Cloudflare runtime and the self-hosted bun
runtime each give a host its `Room` (store, wake-up) and serve the same router (CLAUDE.md, "How to add a runtime";
docs/self-hosting.md).

| Port | Phase 1 adapter |
|---|---|
| `Tracker` | `tracker-github.ts` (REST + Projects v2 GraphQL), `tracker-gitlab.ts` (REST v4, docs/gitlab.md); chosen per repository by `src/adapters/trackers.ts` |
| `Chat` | `chat-telegram.ts` (Bot API, rich messages; updates by webhook, or by getUpdates in the self-hosted runtime: `chat.transport`) |
| `Store` | the runtime's room: `src/runtime/cloudflare/worker.ts` (`SqlStore`, Durable Object SQLite; one object per workspace), `src/runtime/bun/store.ts` (`SqliteStore`, bun:sqlite; one file per workspace). `test/store-contract.test.ts` runs the same cases on both. |
| `Clock` | the workspace host (`Date.now`, its room's wake-up: the Durable Object's alarm, or the bun scheduler's stored wake-up) |
| `Secrets` | Worker secrets by name (`envSecrets`); self-hosted: environment variables, `<NAME>_FILE` files |
| `Files` | `files-paste.ts` (rustypaste-compatible upload) |

## Tracker

Required: `issue`, `openIssues`, `create`, `update` (labels, assignees, open/closed with reason, title, body; one
write), `comment`, `comments`, `commits(branch, since)` (oldest first, first line only; at most `MAX_COMMITS` = 1000, ten pages of 100: one more is
refused with `422 too_many_commits` in one sentence instead of running into the platform's subrequest limit, on
GitHub and GitLab alike; the core does not call it), `compare(base, head)`, `tip(branch)`, `contains(base, head)`.
`tip(branch)` is the head commit of a branch (sha and subject) or null, one commit and never a listing (GitHub:
`GET /repos/{r}/commits/{branch}`; GitLab: `GET /projects/:id/repository/commits/:branch`): where the list of the
main branch's commits starts when nothing names its first commit.
`compare(base, head)` gives the commits after the sha `base` up to `head` (a sha or a branch), oldest first, from ONE
request, or null when one request cannot give them all (too many) or `base` is no ancestor of `head`. GitHub:
`GET /repos/{r}/compare/{base}...{head}` (up to 250 commits; null on a 404, a `status` other than `ahead` or
`identical`, or fewer `commits` than `total_commits`); GitLab: docs/gitlab.md. It is the only way the core reads the
main branch's history: Flowee keeps its own list of the main branch's commits and fills gaps with it
(docs/webhooks.md, "The main branch's commits").
Errors are `Fail`s: `404 not_found` for a missing issue, `502 <tracker>` naming the write that failed, `503
rate_limited` when the tracker's rate limit asks for more than a two-second wait (a shorter `Retry-After` is waited
out once).

Adapters are registered by kind: `src/config/trackers.ts` (`TRACKER_KINDS`: name, default API, repository path form,
capabilities, which the validator reads) and `src/adapters/trackers.ts` (`TRACKERS`: `make(config)` and
`parseRepo(api)`, which `build()` uses for every repository). `test/tracker-contract.test.ts` runs the same port-level
cases against every adapter, each with its own HTTP stand-in; a new adapter adds its harness there.

Optional capabilities, each an object the adapter sets or leaves undefined; `capability(tracker, "pulls")`
turns a missing one into `501 unsupported` (`The tracker does not support pull requests.`):

| Capability | Methods | Used by |
|---|---|---|
| `board` | `setStatus(issue, status)` | the project board column per state (GitHub adapter: when `tracker.project` is set; GitLab: none, label lists need no write) |
| `branches` | `head(name)`, `exists(ref, path)`, `changes(sha)` (files + added lines), `remove(name)` | `pullRequests` (the ticket's branch), `samples` (sample paths on main), `uiReview` (the diff) |
| `pulls` | `forBranch(name)`, `get(n)`, `open()`, `create(head, base, title, body)`, `update(n, {title, body})`, `merge(n, method, subject)`, `files(n)` (every file the pull request changes) | `pullRequests`, `dependencyTickets` |
| `checks` | `forCommit(sha)` (check runs and commit statuses, newest per name; GitHub: the Actions jobs, plus check runs where the token may read them; `permission` in words, a refusal is 403 `forbidden`) | `pullRequests` (`checksGreen`), `releases` (`checks`: the `tested` tag only onto a green commit) |
| `releases` | `latest()` (tag, name, the built-from sha its notes name, body) | `releases` (`source: "release"`) |
| `tags` | `get(name)`, `move(name, sha)` | `releases` (`source: "tag"`, `testedTag`) |
| `alerts` | `open()`, `get(n)` (security alerts: package, severity, advisory, fixed version; `403 forbidden` when the token may not), `permission` | `securityAlertTickets` (GitHub adapter: Dependabot alerts; GitLab: none) |
| `hooks` | `verify(delivery, secret)` (constant time), `id(delivery)`, `parse(delivery)` → `TrackerEvent[]`, `register(url, secret)` (`403 forbidden` when the token may not), `unregister(url)`, `status(url)`, `permission`, `manual`, `events` (optional: the events subscribed to; a change registers the hook again) (`src/ports/hooks.ts`) | webhooks instead of polling (docs/webhooks.md); without it every repository polls |

A workspace that switches on a feature its tracker cannot do is refused when it is loaded
(`$.features.pullRequests: the tracker 'github' cannot do pull requests.`); a call that reaches a missing
capability anyway answers `501 unsupported`. Errors map to the existing codes: a missing pull request is
`404 not_found`, a merge the tracker refuses (not mergeable, head moved, a protected branch) `409 not_mergeable`,
anything else `502 github` / `502 gitlab` naming the call. GitLab's token scopes and roles per feature:
docs/gitlab.md.

### GitHub token permissions per feature

A fine-grained token limited to the workspace's repositories. The base flow needs **Issues: read and write**,
**Metadata: read** and **Contents: read** (commits, compare); a `tracker.project` board needs a classic token with
`repo` + `project` instead (fine-grained tokens cannot write a user's project).

| Feature | Calls | Permission |
|---|---|---|
| `pullRequests` | branch heads, open/update/read pull requests, check runs and statuses, merge, delete the branch | **Pull requests: read and write**, **Actions: read**, **Commit statuses: read**, **Contents: read and write** (merging and deleting a branch write contents) |
| `releases` | the latest release, read a tag | **Contents: read** |
| `releases.testedTag` | move the tag | **Contents: read and write** |
| `releases.checks` | check runs and statuses of main's commits | **Actions: read**, **Commit statuses: read** |
| `samples` | does a path exist on main | **Contents: read** |
| `uiReview` | the files and lines of the ticket's commits | **Contents: read** |
| `dependencyTickets` | list open pull requests, read one, file a ticket | **Pull requests: read**, **Issues: read and write** |
| `dependencyTickets.repos` (each extra repository, same token) | list open pull requests, read one and its checks; with `merge` there: merge, delete the branch. No issue is read or written there | **Pull requests: read**, **Actions: read**, **Commit statuses: read**; with `merge` there **Pull requests: read and write**, **Contents: read and write**; without read access the owner is told once |
| `securityAlertTickets` | list the open Dependabot alerts (cursor pages), read one, file a ticket | **Dependabot alerts: read** (classic: `security_events`, or `repo` for a private repository); without it the owner is told once and no ticket is filed |
| `userFeedback` | labels only | (base) |
| webhooks (`sync.webhooks`, docs/webhooks.md) | list, create, update and delete the repository's webhook | **Webhooks: read and write** (classic: `admin:repo_hook`); without it the workspace polls |

## Chat

A chat adapter implements `Chat` (`src/ports/chat.ts`):

- `parse(update)`: a raw update to a `ChatEvent`: a `message` (update id, chat + topic, sender id, message id,
  text, the message it replies to and whether that is the bot's, album id, content: text / files / voice /
  unsupported) or a `press` (update id, sender, query id, button data, the message pressed). Anything else: null.
- `view(to, view, {forceReply?, placeholder?, replyTo?, keyboard?, removeKeyboard?, quiet?})`, `editView`: every message is a
  view (there is no plain-text method); a `View` is a list of blocks: `{html}` (p, b, i, a, code, pre, details,
  summary; ul/li only inside a ticket's own text), `{buttons}` (a centred row), `{table}` (an optional head, rows
  of cells each with its own buttons in the same row; `align: "center"` centres the cells). A backend with rich messages renders them (Telegram: `sendRichMessage`, `tg-button`); one without
  renders `plain(view)` (text plus keyboard rows, exported by the port) and fakes `details` by showing it.
- `remove`, `dropButtons`, `react`,
  `answer(query, toast?)`, `setCommands(commands, to?)`, `download(file)` (never put a token in an error).
- `endReply(to)` (optional): ends the reply mode a forced reply left in the input box (Telegram: a message with
  `remove_keyboard`, deleted at once).
- Profile: `setName`, `setDescription`, `setShortDescription`, `setPhoto(png)`, `setWebhook(url, secret)`,
  `webhookUrl()`. A backend without one of them makes it a no-op.
- Threads (optional): `createThread(to, name)` opens a thread in a chat and answers its id; `deleteThread(to,
  thread)` deletes one and closes it instead when the chat refuses (Telegram: `createForumTopic`,
  `deleteForumTopic`, `closeForumTopic`, also in private chats with topics on).

The terminal backend (`Terminal`, docs/tui-protocol.md) is the same port over a store: every call becomes an
event with a sequence number that terminals fetch, and its `answer` toast goes to the person who pressed.

The routing of an update to its workspace is the adapter's too (`Telegram.route(update)` gives the chat and
topic; the Worker looks the binding up in the registry). A Discord adapter would map channels/threads to
`ChatRef {chat, topic}`, interactions to `press`, and render views with `plain()` and components.

### The living message (every chat adapter)

The screens of the wizard and the menu follow docs/chat-style.md; the adapter's part of that contract:

- `editView(to, id, view)` replaces message `id` with the view, buttons included, and throws when the chat refuses
  (too old, deleted, another kind of message). An unchanged view is no error. `live(chat, to, id, view)` (in the
  port) edits, and sends the view as a new message only on that refusal or without `id`; the caller deletes the old
  one. A backend that cannot edit at all sends every screen new and deletes the previous one.
- `remove(to, id)` deletes a message, the user's own typed answers included where the chat allows it (Telegram: in
  private chats; the token is always tried, and a refusal is reported in the screen).
- `answer(query, toast?)` answers every button press, a failure as its toast.
- `view(to, view, {keyboard})` is the only way to show a reply keyboard, and `{removeKeyboard: true}` takes it away;
  only the bot request uses it (docs/telegram.md, "Reply keyboards").
- Button kinds: `data` (pressed back), `url` (opens a link), `copy` (copies a text), none (a disabled label).
  Without rich messages, `plain(view)` gives text plus keyboard rows; Telegram never uses it.

### What the wizard needs from a chat adapter

The wizard and the management menu (`src/wizard/`, docs/managed.md) use `view` and `editView` (button data `w:…`,
`m:…`), `remove`, `answer`, `download` (an imported `.json` file) and these optional methods: `sendFile` (exports
and the project key; without it it is sent as a rich message), `setScopedCommands(commands, scope)`
(`default`, `private`, `groups` or one chat) and `setSettings` (bot-wide settings, docs/telegram.md). `parse` must
also give `managed` events (a bot the user created), `chatKind` (private or group), `chatTitle` and `service` (a
note the chat added, deleted by the wizard), and `/bind <code>` or `/start <code>` arrives as a plain message.
Managed bots themselves are the optional `Bots` port (`src/ports/bots.ts`: `token`, `replaceToken`, `access`,
`setAccess`; Telegram: `TelegramBots`). A Discord adapter would render the same views as messages with components,
offer no `managedBot` request (the wizard then skips the bot step: only the instance's bot) and bind
channels/threads with the same `/bind` command.

The tracker side of the wizard: a `RepoReference` (`src/ports/tracker.ts`) turns what the user pastes into
`owner/name` (GitHub: `githubRepo`, links, remotes, an Enterprise host), and a `TokenHelp` gives the token's
permissions for the switched-on features, a link to the token form with what its link can fill in, the steps it
cannot (`steps`, shown as highlighted rows) and an alternative kind of token (`alt`); `reach()` lists what a token
can see, so the wizard can say when it is wider than the workspace needs.

## Chat backends

The backends a workspace can have are registered like the trackers: their kinds in `src/config/chats.ts`
(`CHAT_KINDS`: name, the document section that configures it, whether it needs a messenger account) and their
adapters in `src/adapters/chats.ts` (`CHATS`, by the same keys; `chatOf()` is the one place `build()` picks them).
Today: `telegram` (section `chat`, `src/adapters/chat-telegram.ts`) and `tui` (section `tui`,
`src/adapters/chat-tui.ts`, the terminal client protocol of docs/tui-protocol.md).

A workspace has one or both. Both: `Tee` shows the Telegram conversation in the terminals too. Telegram gives
the message ids, the terminal side mirrors every view under the same id, and a press or a message from a
terminal reaches the same envoy as one from Telegram. The envoy keeps one conversation's state (the card on
screen, the bar, the drafts, the message ids), so a second backend is a second window on the same conversation,
never a second conversation: an answer given in one shows in the other.

A new chat backend:

1. Its kind in `CHAT_KINDS`, its section in `WorkspaceDoc` (`src/config/document.ts`) and the schema
   (`src/config/schema.ts`, `bun run schema`), rows in docs/configuration.md and the configure skill's fields.
2. Its adapter implementing `Chat` (below) and its entry in `CHATS`; when the backend has no messenger of its own
   (a web page, an app), implement it over the terminal protocol instead: `Terminal` already is the server side,
   and only the client is new (docs/tui-protocol.md is the contract; `tui/state.ts` the reference client state).
3. Its route in `src/runtime/router.ts` (who it is: a key, a webhook secret; then the workspace), handed to the
   host (`WorkspaceHost.fetch`) under the workspace's lock.
4. Its tests: the scripted walks of `test/tui.test.ts` are the pattern (a card answered, two people, files,
   retries and reconnects), and the views through its renderer as in `test/tui-parity.test.ts`.

The optional `panel(to, view)` of the port is a side view the envoy keeps current (the open items with their
Open buttons): the terminal's inbox pane; Telegram has none.

## WorkspaceRegistry

`src/config/registry.ts`: `list`, `get(id)`, `byDigest(sha256hex)` (the API token's workspace and instance),
`byChat({chat, topic})`, `export(id)`, `exportAll()`, `import(doc)` (create or replace, validated before anything
changes), `importAll(instanceDoc)`. `StaticRegistry` is the standalone instance's configuration; `StoredRegistry`
(the managed mode) keeps the same in a `Store` (the Instance Durable Object's SQLite) with each workspace's owner
and paused flag, written through on every change.
