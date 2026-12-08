# Configuration

An instance is one deployment of the Worker, or one self-hosted process. Its configuration is **instance options**
(Worker vars; self-hosted: environment variables, docs/self-hosting.md), the **workspace documents** and the
**secrets** those documents name.

## Instance

| Var | Values | Default | Meaning |
|---|---|---|---|
| `FLOWEE_MODE` | `standalone`, `managed` | `standalone` (`bun run deploy`: `managed` when the document has `instance`) | Standalone: exactly the workspaces configured at deploy, one bot, nothing creates or changes a workspace at run time; management commands and updates are ignored, `/admin/*` answers `501 unsupported` and no managed-bot method is ever called. Managed: workspaces are made in the chat (docs/managed.md) or imported, kept in the Instance Durable Object; each has the instance's bot or its own managed bot. Any other value: `501 unsupported` to every request. |
| `FLOWEE_CONFIG` | JSON | `flowee.config.json` | The instance document below (or a single workspace document). As a var or a secret it wins over the committed `flowee.config.json` next to `wrangler.toml`. `bun run deploy` uploads `flowee.config.local.json` (git-ignored: a deployment's chat ids and URLs stay out of the repository) as this secret with every version; delete the secret to fall back to the committed file. In the managed mode its workspaces are preconfigured: imported at start (owner: the instance owner) and kept up to date when the document changes. |
| `FLOWEE_KEY` | secret | | Managed mode, required: the key secrets entered in the chat are sealed with (AES-GCM, key = SHA-256 of this value). Changing it makes every stored secret unreadable. |
| `FLOWEE_ADMIN_TOKEN` | secret | | Managed mode: the bearer token of the configuration API (`/admin/*`, docs/api.md); without it that API answers 401. |

The instance document is `{"flowee": 1, "workspaces": [<workspace>, …], "instance": {…}}`
(`schema/instance.schema.json`); `instance` is required in the managed mode:

| Field | Type | Default | Meaning |
|---|---|---|---|
| `instance.bot.token`, `instance.bot.webhookSecret` | secret names | required | The instance bot (on Telegram: a bot with bot management enabled in BotFather). |
| `instance.bot.username` | string | | Its username, shown in the wizard. |
| `instance.publicUrl` | `https://…` | required | The Worker's URL; webhooks: `<url>/telegram` (instance bot), `<url>/telegram/w/<workspace>` (own bots). |
| `instance.transport` | `webhook`, `polling` | `webhook` | How the instance bot's and the own bots' updates arrive; `polling` only self-hosted (docs/self-hosting.md), the Worker refuses it. |
| `instance.owner` | chat user id | required | The instance owner; owns the preconfigured workspaces. |
| `instance.creators` | chat user ids | `[owner]` | Who may create workspaces (the wizard and imports). Everyone else gets one sentence saying so. |
| `instance.limits.workspacesPerUser` | integer ≥ 1 | `5` | Workspaces one user may own. |
| `instance.profile` | `{name, description, shortDescription, photo}` | Flowee's own texts, the bundled photo | The instance bot's profile (docs/telegram.md). |
| `instance.tui` | object | | People who set up and manage workspaces in the terminal (`flowee-tui`, docs/tui.md): they see a seat *Setup and management* with the same wizard and menu as the instance bot. Workspaces they set up get the terminal as their inbox (`tui`, no chat). Every manager of a workspace's `tui.people` sees the seat too, to manage that workspace. |
| `instance.tui.people` | array, ≥ 1 | required | The people. |
| `instance.tui.people[].id` | string `^[a-z0-9][a-z0-9-]{0,31}$` | required | The person's id. |
| `instance.tui.people[].name` | string | the id | The display name; the first person of a workspace they set up. |
| `instance.tui.people[].role` | `member`, `manager` | `member` | `manager` may set up workspaces (as `creators` on Telegram); `member` only manages workspaces that name them as a manager. |
| `instance.tui.people[].key` | SHA-256 hex | required | The digest of the person's key (`flowee-tui --new-key`). |
| `instance.trackerApi` | URL | `https://api.github.com` | The tracker API of workspaces made in the wizard. |
| `instance.tokenDays` | integer 1 to 365, or `"none"` | `365` | The token lifetime the wizard asks for when a workspace's `tracker.tokenDays` names none. |

Workspace ids must be unique, no two workspaces may bind the same chat and topic, and a repository belongs to one
workspace only. In managed mode a workspace bound to a private chat with the instance bot without `chat.topicId`
gets a thread of its own there and its id as `chat.topicId` (docs/telegram.md, "Groups and topics"), so several
workspaces share one private chat; the rule holds for groups, group topics and topics given in the document.
In standalone mode every workspace with a chat must name the
same `chat.token` and `chat.webhookSecret` (one bot).

## Secrets

Documents never hold a secret, only its **name** (`^[A-Z][A-Z0-9_]*$`); the value is a Worker secret
(`wrangler secret put NAME`). An exported document therefore contains no secret, an imported one validates
without any, and `missingSecrets(doc, secrets)` lists the names the instance still lacks.

| Field naming a secret | The secret's value |
|---|---|
| `tracker.token` | the tracker token (GitHub: a fine-grained token with Issues read/write and Contents read on the repository; a classic token with `repo` + `project` when `tracker.project` is set. GitLab: a project or personal access token with `api` scope and at least the Planner role, Developer for the code features: docs/gitlab.md) |
| `agents.key` | the SHA-256 hex of the project key (`printf %s "$KEY" \| sha256sum`), never the key |
| `roles[].secret` | the SHA-256 hex of the instance's API secret (`printf %s "$SECRET" \| sha256sum`), never the secret |
| `chat.token` | the bot token |
| `chat.webhookSecret` | a random string; Telegram sends it back with every update |
| `files.token` | the upload endpoint's token |

## The workspace document

One JSON document is a workspace's whole configuration: flow, tracker, roles, owners, chat, texts, schedule.
`schema/workspace.schema.json` is its JSON Schema (generated by `bun run schema` from `src/config/schema.ts`; a
test keeps both and the TypeScript types in step). The validator reports every problem as one sentence starting
with its JSON path, e.g. `$.tracker.repos: must have at least 1 item(s).` Check a document before submitting it
with the same validator the Worker runs: `bun run validate <file>…` (a workspace or an instance document; exit 0
valid, 1 a problem, 2 unreadable).

### Fields

| Field | Type | Default | Meaning |
|---|---|---|---|
| `flowee` | `1` | required | Schema version. |
| `id` | string `^[a-z0-9][a-z0-9-]{0,62}$` | required | Workspace id; the API base is `/w/<id>`. |
| `name` | string | | Display name. |
| `flow` | object | required | `{"preset": "trunk"}` or `{"chart": {…}, "options": {…}}` (inline XState statechart and options, see docs/flows.md). |
| `flow.preset` | `"trunk"`, `"pr-release"` | | A named starting point; both load the one chart `flows/flow.json`, whose parts switch with `features` only (docs/flow-features.md): `trunk` starts as Single branch, `pr-release` as Feature branches with Versioning. |
| `flow.chart`, `flow.options` | object | | An inline flow; validated by the same loader as presets. |
| `features` | object | `{}` | Feature switches of the flow, each off unless given; see Features below. |
| `extensions` | array | `[]` | Flow extensions merged into the chart in order: an inline extension document (`{"name": "security-review", "states": {…}, "on": {…}, …}`) a shipped one by name (`"builtin:samples"`), or a shipped one with its options (`{"name": "builtin:samples", "options": {"root": "Samples/", "notNeededLabel": "no sample"}}`: an object whose `name` starts with `builtin:` takes only `name` and `options`; the options of `builtin:samples` are `root`, default `""`, and `notNeededLabel`, default `not file related`); see docs/flows.md, "Extending the flow". The workspace stays one self-contained document. |
| `extensions[].name` | string | | Of an object entry: the extension's name, unique in the workspace. Starting with `builtin:` it names a shipped extension, and the entry takes only `name` and `options`. |
| `extensions[].options` | object | `{}` | The options of the shipped extension `name` names; unknown keys are refused. `builtin:samples` has the two below. |
| `extensions[].options.root` | string | `""` | `builtin:samples`: sample paths must start with this (e.g. `Samples/`). |
| `extensions[].options.notNeededLabel` | string | `not file related` | `builtin:samples`: a ticket with this label needs no sample to become `ready`. |
| `tracker` | object | required | The tracker that keeps the record. |
| `tracker.type` | `"github"`, `"gitlab"` | `"github"` | The tracker of every repository that names none (docs/gitlab.md for GitLab). |
| `tracker.repos` | array, ≥ 1, of paths or `{repo, alias?, token?, mainBranch?, type?, api?}` | required | The repositories. With several, a ticket is `alias#n` (see "Several repositories" below). |
| `tracker.repos[].repo` | `owner/name` (GitLab: `group/subgroup/project`, any depth) | required | The repository's path on its tracker. |
| `tracker.repos[].alias` | string `^[a-z0-9][a-z0-9-]{0,31}$` | the last path part, lowercased | The `app` of `app#12`; unique in the workspace. |
| `tracker.repos[].token` | secret name | `tracker.token` | This repository's own tracker token; required when its `type` differs from `tracker.type`. |
| `tracker.repos[].mainBranch` | string | `tracker.mainBranch` | This repository's branch commits land on. |
| `tracker.repos[].type` | `"github"`, `"gitlab"` | `tracker.type` | This repository's tracker: a workspace may mix GitHub and GitLab repositories, each ticket goes through its own repository's tracker. |
| `tracker.repos[].api` | URL | `tracker.api` when its type is `tracker.type`, else the type's public API | This repository's tracker API (self-managed GitLab `https://gitlab.example.com/api/v4`, GitHub Enterprise). |
| `tracker.mainBranch` | string | `main` | The branch commits land on. |
| `tracker.api` | URL | `https://api.github.com` (`gitlab`: `https://gitlab.com/api/v4`) | The API base of `tracker.type` (GitHub Enterprise, self-managed GitLab, a local stand-in). |
| `tracker.token` | secret name | required | The tracker token, shared by every repository without its own. |
| `tracker.project` | `{owner, number}` | | A user's GitHub Projects (v2) board whose Status follows the state (needs a classic token). |
| `tracker.project.owner` | string | required | The user login owning the project. |
| `tracker.project.number` | integer ≥ 1 | required | The project number. |
| `tracker.tokenDays` | integer 1 to 365, or `"none"` | `365` (else `instance.tokenDays`) | The lifetime the wizard's token link asks for: GitHub's `expires_in` (1 to 365 days, or `none` for no expiry; an organisation's lifetime policy may still cap it); GitLab's form takes no expiry in the link, so the screen asks for a date that many days ahead (GitLab caps it at 365). |
| `tracker.notPlannedLabel` | string | `not planned` | GitLab stores no close reason: a ticket the flow closes as not planned (`drop`) gets this label, taken off again when it reopens. GitHub uses its own `not_planned` reason. |
| `agents` | object | | The project key and how agents sign in (docs/api.md, "Agents"); new workspaces use it instead of `roles`. |
| `agents.key` | secret name | required | Holds the SHA-256 hex of the project key: it lists the roles (`GET /v1/roles`) and creates, changes and removes agents (`/v1/agents`). |
| `agents.secrets` | `project` \| `per-agent` | `project` | `project`: an agent acts with the project key and its name (`X-Flowee-Agent`). `per-agent` (strict): `POST /v1/agents` answers the new agent's own secret once, and the project key cannot act as an agent. |
| `roles` | array, ≥ 1 | `agents` or this | Agents with a secret each, named in the document (the former way, kept working). Without `agents` the owner role must be among them. |
| `roles[].instance` | string `^[a-z0-9][a-z0-9-]*$` | required | Instance name (claims belong to it), unique. |
| `roles[].role` | string | required | A role of the flow (`trunk`: board, developer, tester, owner). |
| `roles[].secret` | secret name | required | Holds the SHA-256 hex of this instance's API secret. |
| `owners` | array, ≥ 1 | required | The humans in the loop. |
| `owners[].name` | string | | Name. |
| `owners[].tracker` | string | | Tracker login, assigned while a ticket is in the inbox state (the first owner that has one). |
| `owners[].chat` | numeric string | | Chat user id; only owners' messages and button presses count. |
| `chat` | object | | The owner's chat (the envoy). Without it the API works alone and `escalate` answers `queued`. |
| `chat.type` | `"telegram"` | required | The chat adapter. |
| `chat.token` | secret name | required | The bot token. |
| `chat.webhookSecret` | secret name | required | The webhook's secret token. |
| `chat.username` | string | | The bot's username, so `/cmd@Bot` is recognised; other bots' commands are text. |
| `chat.chatId` | numeric string | required | The bound chat: a private chat, a group or a supergroup. |
| `chat.topicId` | integer ≥ 1 | | Bind only this forum topic of the chat (without it, the whole chat). |
| `chat.publicUrl` | `https://…` | | The instance's public URL: `GET /setup` sets the webhook (`<url>/telegram`) and the bot profile from this workspace. Give it in one workspace only. |
| `chat.managed` | boolean | `false` | Managed mode: the workspace's own bot, created through the instance bot; its webhook is `<publicUrl>/telegram/w/<id>` and its profile and settings come from this workspace. Without it the workspace uses the instance's bot. |
| `chat.transport` | `webhook`, `polling` | `webhook`; self-hosted: `polling` when no public URL is configured | How the bot's updates arrive. `webhook`: Telegram POSTs to `<publicUrl>/telegram` (needs `chat.publicUrl`). `polling`: the self-hosted runtime fetches them with getUpdates and needs no public address (docs/self-hosting.md); the profile is set at start. The Worker supports only `webhook` and refuses `polling`. |
| `chat.members` | array of user ids | every member | In a group or topic: only these users work the tickets (the owners always do). Refused for a private chat. |
| `tui` | object | | The terminal interface (docs/tui.md): people who sign in with `flowee-tui`. With `chat` too, Telegram and the terminals show one conversation: the same cards, bar and answers, each answer visible in both. Without `chat` the workspace needs no messenger at all. |
| `tui.people` | array, ≥ 1 | required | Who may sign in. More than one person makes the inbox a team inbox: answers are signed by name and the first answer to a card wins. |
| `tui.people[].id` | string `^[a-z0-9][a-z0-9-]{0,31}$` | required | The person's id, unique in the workspace (in `/admin/workspaces/<id>/people/<person>`). |
| `tui.people[].name` | string | the id | The display name; signs the person's answers in a team inbox. |
| `tui.people[].role` | `member`, `manager` | `member` | `member` answers the inbox; `manager` also manages the workspace in the managed mode (people and their keys). |
| `tui.people[].key` | SHA-256 hex | required | The digest of the person's key (`flowee-tui --new-key` writes the key to its key file and prints only this digest). The key itself is never in a document. One key may open several workspaces: give the same digest in each. |
| `files` | object | | Where files the owner sends are uploaded; without it files are refused. |
| `files.url` | URL | required | A rustypaste-compatible endpoint (multipart `file`, `Authorization`, `expire` headers; answers the link). |
| `files.token` | secret name | required | The upload token. |
| `files.expire` | string | `90d` | The `expire` header. |
| `texts` | object | | Texts the envoy and the flow show. |
| `texts.owner` | string | `Owner` | The owner's comment signature (`Owner:`). |
| `texts.cardHeading` | string | `For the owner` | The card heading (`### For the owner`). |
| `texts.botName` | string | `Flowee Envoy` | The bot's name. |
| `texts.project` | string | the id | The project's name in the texts below. |
| `texts.welcome` | string (HTML) | built from `botName` and `project` | The one-off welcome. |
| `texts.about` | string | `Your <project> review inbox as a todo list: tests, questions and decisions waiting for you, answered by replying.` | The bot description. |
| `texts.shortAbout` | string | `The <project> review inbox as a todo list.` | The short description. |
| `texts.filedBody` | string | `Filed by the owner through Envoy; the Board writes the spec from their words.` | First line of a ticket filed from the chat. |
| `texts.untitled` | string | `Request from the owner` | Title of a ticket filed with an empty first line. |
| `texts.memberSign` | string | `{who}` | The signature of an answer given in a group or topic: `{who}` is the name with `(@username)`, `{name}` and `{username}` alone (docs/envoy.md, "Teams"). |
| `schedule` | object | | Times. |
| `schedule.timezone` | IANA zone | `UTC` | The digest hour and "answered today". |
| `schedule.digestFrom` | integer 0-23 | `9` | The morning digest is sent from this hour… |
| `schedule.digestTo` | integer 1-24 | `12` | …until before this hour. |
| `sync` | object | | How Flowee learns of tracker changes (docs/webhooks.md). |
| `sync.webhooks` | `auto`, `off`, `required` | `auto` | `auto`: Flowee registers the tracker's webhook itself and polls only while it is missing or unhealthy; `off`: polls as before; `required`: never polls, reports failing webhooks instead. |
| `sync.reconcileMinutes` | integer 5-1440 | `30` | With healthy webhooks, a full listing this often catches missed deliveries. |
| `sync.pollMinutes` | integer 1-60 | `1` | Without webhooks, a full listing this often (per repository). |
| `managers` | array of user ids | the creator only | Managed mode: who manages the workspace besides the one who set it up: configuration, secrets, pause, delete, export. A manager's changes keep the creator as creator and do not add the manager to `owners`. Also edited from the chat: 🧑‍💼 Managers under `/workspaces` (an invite link adds one, ➖ Remove takes one out). |
| `profile` | object | | The bot's profile. |
| `profile.photo` | `https://…` | | A PNG fetched and set as the bot's photo (once per change). |

### Several repositories

A workspace has one flow over one or several repositories. With one, a ticket is its issue number, exactly as
before: `12` in API bodies, `#12` in texts, commits end with ` (#12)`. With several, a ticket is `alias#n`
everywhere: API bodies and query strings (`{"n": "app#12"}`, `show?n=app%2312`; a bare number is refused),
responses (`"n": "app#12"`, `queue: ["app#1", "lib#1"]`), cards, lists and error texts. A commit names its
ticket with ` (#12)` in the ticket's own repository or with ` (app#12)`; only commits of the ticket's repository
(on its branch) count. `Depends on: #3, lib#4` resolves a bare `#3` in the ticket's own repository. `file`
takes an optional `repo` (an alias; default the first repository).

Queues across repositories: within each state the lower issue number goes first, and on equal numbers the
repository listed first (the board's hand-over order stays oldest hand-over first). Storage keys are the
ticket's global id: its repository's slot × 10⁹ + its number. The first repository a workspace had holds slot
0, so a one-repository workspace stores plain numbers as it always did; slots are kept per repository
(`owner/name`) in the workspace's storage, so renaming an alias or reordering the list never moves a ticket.
A repository removed and added again gets its old slot back.

Repositories may live on different trackers (`tracker.repos[].type`, `tracker.repos[].api`): each ticket's issue,
comments, commits, pull or merge request, checks, tags and releases go through its own repository's tracker, and
every feature must be one each of them can do. The same path on GitHub and on GitLab, or on github.com and an Enterprise
host, is two repositories: across workspaces a repository is `<type>:<API host>/<path>` (`repoIdent`), so neither the
one-workspace-per-repository rule nor the wizard mixes them up; ticket slots keep their stored key (the path on
GitHub, `<type>:<host>/<path>` elsewhere). Webhook deliveries are addressed per workspace and alias
(`/hooks/<workspace>/<alias>`), so they need no such key.

### Features

Each feature is off unless the document gives it: `true` switches it on with the defaults, an object with options,
`false` or absence leaves it off. Branching is `pullRequests` (off: Single branch, on: Feature branches); Versioning
is `releases`, available with either; the rest are independent options (docs/flow-features.md). A feature an inline
flow has no states for, or that its tracker cannot do, is refused. docs/flows.md ("Features") says how a flow tags them;
docs/adapters.md lists the token permission each one needs; docs/flow-features.md says what each one adds.

| Field | Type | Default | Meaning |
|---|---|---|---|
| `features.pullRequests` | `true` or object | off | A branch and a pull request per ticket. The developer pushes the branch and calls `pr` (the Worker opens or updates the pull request); `handoff` needs it open with its checks green (or merged, see `merger`). |
| `features.pullRequests.branch` | string with `{n}` | `flowee/{n}` | The ticket's branch name (the client creates it). |
| `features.pullRequests.checks` | array of names | `[]` | Checks that must be green on the pull request's head; empty: every check run and status, and at least one. |
| `features.pullRequests.method` | `merge`, `squash`, `rebase` | `merge` | How the pull request is merged; the merge commit's subject ends with the ticket suffix (` (#n)`). |
| `features.pullRequests.merger` | `flow`, `developer` | `flow` | `flow`: the tester tests the pull request's head and `pass` merges it. `developer`: the developer merges with `merge` (checks green) before `handoff`, and the tester tests the main branch. |
| `features.pullRequests.deleteBranch` | boolean | `true` | Delete the branch after the merge. |
| `features.releases` | `true` or object | off | Releases: which one contains a ticket, test cards held until then, the version line, the `tested` tag. |
| `features.releases.source` | `release`, `tag` | `release` | `release`: the latest published release (its notes' `build from <sha>` names the built commit, else its tag's commit). `tag`: the commit `tag` points at (a moving tag). |
| `features.releases.tag` | string | | The tag marking the published build (`source: "tag"`, required there). |
| `features.releases.testedTag` | string | | A tag the cron moves forward over the main branch as far as no commit belongs to a ticket still in an untested state (`meta.untested`); CI can release from it. |
| `features.releases.checks` | array of names | `[]` | `testedTag` lands only on a commit with these checks green. |
| `features.releases.skip` | array of commit types | `["docs", "chore", "test"]` | `testedTag` never lands on a commit of these types. |
| `features.releases.hold` | boolean | `true` | A `Kind: test` card for a ticket whose commits the release lacks waits in `awaiting release`; the cron hands it to the owner when a release has them. |
| `features.releases.versionLine` | boolean | `true` | Test cards say `📦 In <version> or later`: the first of the last 10 published releases that has every commit of the ticket (the minimum version to install); no line while no published build has them all, or for a ticket without commits. |
| `features.releases.prerelease` | boolean | `false` | `true`: a non-draft prerelease counts as a published release too (the hold, the version line; `source: "release"`), for a project that publishes a rolling prerelease. Drafts never count. GitLab has no prerelease flag: nothing changes there. |
| `features.releases.tags` | array of tag names | `[]` | Only releases with exactly one of these tags count as published (the hold, the version line; `source: "release"`); every other release is ignored, however many are newer. For a repository with a release that is not the published build, e.g. a side prerelease holding files next to the rolling one. No patterns. Empty: every release counts. |
| `features.samples` | `true` or object | off | The former samples switch, still read: with a preset the workspace gets the `builtin:samples` extension (the `sampler` role, the states `needs samples`, `in procurement`, `samples unobtainable`, `Kind: sample` cards) with these options in its `pathsExist` guards; with an inline chart, a switch of that chart's own `samples` tags. New documents name `"extensions": ["builtin:samples"]` instead, or with options `"extensions": [{"name": "builtin:samples", "options": {"root": "Samples/", "notNeededLabel": "no sample"}}]`; an `extensions` entry for samples wins over this switch. |
| `features.samples.root` | string | `""` | Sample paths must start with this (e.g. `Samples/`). |
| `features.samples.notNeededLabel` | string | `not file related` | A ticket with this label needs no sample to become `ready`. |
| `features.uiReview` | object | off | A `pass` whose commits change the UI goes to `board review` with an owner card instead of closing. |
| `features.uiReview.paths` | array of globs | `[]` | A change to a file under one of them is a UI change (`**/ui/**`, `**/src/main/res/**`). |
| `features.uiReview.addedFiles` | array of globs | `[]` | A file added under one of them is a UI change (a new view). |
| `features.uiReview.addedLines` | array of regular expressions or `{pattern, paths}` | `[]` | An added line matching one is a UI change (`@Composable`), in every changed file. An entry `{"pattern": "@Composable", "paths": ["**/src/main/**/*.kt"]}` is matched only in files under one of its globs (both required, `paths` not empty); both forms mix in one list. |
| `features.uiReview.ignore` | array of globs | `[]` | Files never counted (`formats/**`, tests). |
| `features.dependencyTickets` | `true` or object | on in both starting points | The cron files one ticket per open pull request of these authors (Dependabot or Renovate: `deps: <title> (PR #p)`, body `Pull request: #p`); its hand-off needs that pull request merged. |
| `features.dependencyTickets.authors` | array | `["dependabot[bot]", "renovate[bot]"]` | Pull request authors. |
| `features.dependencyTickets.labels` | array | `[]` | Labels the ticket gets (e.g. `not file related`). |
| `features.dependencyTickets.repos` | array | `[]` | Extra repositories (`owner/name`; GitLab: `group/subgroup/project`) that are not repositories of the workspace, on its tracker kind, API and `tracker.token`: each open pull request of `authors` there becomes one ticket in the workspace's first repository, `deps(<repo>): <title> (<repo>#p)`, body `Pull request: <repo>#p`; `show`, `merge` and `handoff` act on that pull request there. No issue is read or written and no webhook registered there. Refused: a path of another kind, a duplicate, a repository of the workspace. |
| `features.securityAlertTickets` | `true` or object | off | Every open security alert of a repository (GitHub: Dependabot alerts) becomes one ticket in the first state (`security: <package> (<severity>): <summary> (alert #a)`, body `Security alert: #a`), never twice: a `dependabot_alert` delivery files a new one at once, a check of every open alert every `checkHours` catches the rest. A fixed or dismissed alert changes nothing; its ticket stays as it is. Needs the token permission **Dependabot alerts: read**; without it the owner is told once. GitLab repositories are skipped. |
| `features.securityAlertTickets.labels` | array | `["bug"]` | Labels the ticket gets besides the first state's. |
| `features.securityAlertTickets.checkHours` | integer 1–168 | `6` | Hours between two checks of every open alert per repository. |
| `features.userFeedback` | `true` or object | off (the wizard always sets it) | User feedback: tickets carrying `label` are untrusted text from outside the team. With `autoTriage` they go to `role` automatically (in any state) until `triage` or `checked` removes the label; without it a new ticket with the label waits for a human first: the cron moves it from `needs triage` to the owner's inbox as a card (triage it, drop it, or answer the reporter), and the owner's answer removes the label and hands it to the board. |
| `features.userFeedback.label` | string | `feedback` | The label that marks user feedback (an outside service or the reporter's form sets it). |
| `features.userFeedback.role` | string | `board` | The role that triages it. |
| `features.userFeedback.autoTriage` | boolean | `true` | `true`: the board triages it automatically; `false`: it waits for a human first. The wizard's switch is this value. |
| `features.untrustedReports` | `true` or object | off | The former name of `userFeedback` with `autoTriage: true` (`label`, `role` as there); still valid, read only when `userFeedback` is absent; the wizard rewrites it as `userFeedback`. |
| `features.untrustedReports.label` | string | `feedback` | As `userFeedback.label`. |
| `features.untrustedReports.role` | string | `board` | As `userFeedback.role`. |

### Invalid combinations (one sentence each)

- A `roles[].role` that is no role of the flow; an `instance` used twice; neither `agents.key` nor `roles`; `roles`
  without the owner role and without `agents`.
- Two repositories with the same alias, the same repository twice on one tracker, or a name that gives no usable alias.
- A repository path that is not of its tracker's form (GitHub: `owner/name`); a repository whose `type` differs from
  `tracker.type` without its own `token`; `tracker.project` (a GitHub board) without any GitHub repository.
- No instance with the flow's owner role (`trunk`: `owner`): the owner could not answer through the API.
- `chat` without any `owners[].chat`.
- `files` without `chat` or `tui`; two `tui.people` with the same `id` or `key`; `profile` without `chat.publicUrl` (unless `chat.transport` is `polling`).
- `schedule.digestFrom` not before `schedule.digestTo`; a `schedule.timezone` that is no IANA zone.
- An inline `flow` that does not load (every problem of docs/flows.md's checks).
- A feature the flow has no states for, or that the tracker cannot do (`$.features.samples: the inline flow has no
  feature 'samples'.`); `releases.source: "tag"` without `releases.tag`; `releases.testedTag` equal to `releases.tag`;
  `uiReview` without any of `paths`, `addedFiles`, `addedLines`, or with an `addedLines` entry (or its `pattern`) that is no regular
  expression; `untrustedReports.role` that is no role of the flow; an instance of a role whose feature is off.
- In an instance document: a workspace id twice; two workspaces bound to the same chat and topic (managed mode
  gives each workspace on a private chat with the instance bot its own thread first, so those do not clash); one repository
  in two workspaces (their claims and tickets would clash); (standalone) two different bots.

### Example

```json
{
  "flowee": 1,
  "id": "acme",
  "flow": { "preset": "trunk" },
  "tracker": { "type": "github", "repos": ["acme/app"], "token": "ACME_GITHUB_TOKEN" },
  "roles": [
    { "instance": "board", "role": "board", "secret": "ACME_BOARD" },
    { "instance": "dev1", "role": "developer", "secret": "ACME_DEV1" },
    { "instance": "tester", "role": "tester", "secret": "ACME_TESTER" },
    { "instance": "owner", "role": "owner", "secret": "ACME_OWNER" }
  ],
  "owners": [{ "name": "Ann", "tracker": "ann", "chat": "123456789" }],
  "chat": {
    "type": "telegram", "token": "TELEGRAM_BOT_TOKEN", "webhookSecret": "TG_WEBHOOK_SECRET",
    "username": "AcmeEnvoyBot", "chatId": "123456789", "publicUrl": "https://flowee.acme.workers.dev"
  },
  "texts": { "owner": "Ann", "cardHeading": "For Ann", "botName": "Acme Envoy", "project": "Acme" },
  "schedule": { "timezone": "Europe/Zurich" }
}
```

## Agents

A workspace names a project key (`"agents": {"key": "ACME_KEY"}`), not its agents: the agents are identities kept in
the workspace's storage, created, renamed, paused and removed through the API with the key (docs/api.md, "Agents";
`flowee.py roles`, `flowee.py agents add <role> <name>`). An export therefore holds no agents; an imported copy gets
its own key, and its agents create themselves again. A document may still list agents with their own secrets
(`roles`, the former way): they keep working, beside the key or without it. `agents.secrets: "per-agent"` (strict)
gives every agent created its own secret and keeps the key from acting as an agent; docs/api.md, "One key or a
secret per agent", has the trade-off.

## Secrets in the managed mode

Workspaces made in the chat name their own secret slots, `W_<ID>_TRACKER`, `W_<ID>_BOT`, `W_<ID>_HOOK`,
`W_<ID>_KEY` (the project key) and `W_<ID>_<INSTANCE>` (agents a document names with their own secrets); the values are sealed in the Instance object's storage (AES-GCM under `FLOWEE_KEY`), never
logged, echoed or exported. A slot named by a document that is neither sealed there nor a Worker secret is
missing: the wizard asks for it (the tracker token as a message it deletes at once), generates it (the project key: shown
once, only the SHA-256 kept) or the API takes it (`PUT /admin/workspaces/<id>/secrets`). A
document imported in the chat always gets the workspace's own slots, so it can never reach another workspace's
token; the configuration API (the operator's) keeps the names it is given.

## Export and import

`WorkspaceRegistry.export(id)` returns the document as imported; `exportAll()` the instance document;
`import(doc)` creates or replaces one workspace after validating it (and the instance with it); `importAll(doc)`
replaces them all. Nothing changes when a document is invalid. In standalone mode the registry is built from
`FLOWEE_CONFIG` at start; to change a workspace, edit the document and deploy.
