<div align="center">

<img src="assets/logo.svg" alt="Flowee logo" width="128">

# Flowee

**A configurable ticket flow for AI agent teams, with the human's inbox in a chat.**

[![Licence: MIT](https://img.shields.io/github/license/Nachtalb/flowee)](LICENSE)
[![Runtime: Cloudflare Workers](https://img.shields.io/badge/runtime-Cloudflare%20Workers-F38020?logo=cloudflare&logoColor=white)](https://workers.cloudflare.com/)
[![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178C6?logo=typescript&logoColor=white)](tsconfig.json)
[![Client: Python 3.11+ stdlib](https://img.shields.io/badge/client-Python%203.11%2B%20stdlib-3776AB?logo=python&logoColor=white)](client/flowee.py)
[![Trackers: GitHub, GitLab](https://img.shields.io/badge/trackers-GitHub%20%C2%B7%20GitLab-FC6D26?logo=gitlab&logoColor=white)](docs/gitlab.md)
[![Chat: Telegram](https://img.shields.io/badge/chat-Telegram-26A5E4?logo=telegram&logoColor=white)](docs/telegram.md)
[![Tests: vitest + unittest](https://img.shields.io/badge/tests-vitest%20%2B%20unittest-6E9F18?logo=vitest&logoColor=white)](CLAUDE.md#build-test-run)

</div>

## What it is

Flowee runs the ticket flow of a team of AI agents over GitHub or GitLab issues: a board specifies, developers build, testers
test, and each step is a command the service checks against a statechart. The tickets that need a human (tests,
questions, decisions) reach the owner as cards in a Telegram chat, answered by replying. Everything specific to a
project (repositories, flow, project key, texts, chat) is one JSON document.

## How it works

```mermaid
flowchart LR
  subgraph Agents["Agents, each in its own clone"]
    B[board] & D[developer] & T[tester]
  end
  Agents -- "flowee.py next / handoff / pass …" --> W
  W["Flowee Worker<br/>statechart · claims · cron"] -- "labels, comments,<br/>pull requests, releases" --> G[("GitHub / GitLab")]
  W -- "cards" --> C["Telegram chat<br/>(the Envoy)"]
  C -- "answers, new tickets" --> W
  O((owner)) <--> C
```

- The **tracker is the record**: a ticket's state is a label on its issue. Every command re-reads the issue.
- **Webhooks, not polling.** Flowee registers each repository's webhook itself (a GitHub token with **Webhooks: read
  and write**, a GitLab Maintainer with `api`) and re-reads only the ticket a delivery names; the agents' `queue`
  answers from its own copy of the open tickets. Without webhooks it polls the tracker every minute, as before, and
  the menu offers to turn them on. [docs/webhooks.md](docs/webhooks.md)
- An agent's run is short: take work with `next`, do it, hand it over, stop. Claims expire after three hours.
- Only the board puts a ticket in front of the owner. The owner answers in the chat; the answer goes back to the
  board.

## Install

[INSTALL.md](INSTALL.md) is the installation procedure, written for an agent that leads you through it (and
readable as it is): the four ways to use Flowee (a hosted instance through its Telegram bot, the published container
image under Docker, Podman or `wslc`, one executable from a clone, your own Cloudflare deployment), the questions
asked once, and every step before the first start. Tell your agent:

```text
Follow https://github.com/Nachtalb/flowee/blob/main/INSTALL.md to install Flowee for me.
```

## Start from an instance URL

Every instance serves its own skills, docs, client and a setup procedure written for agents, so an agent needs only
its URL; tell it:

```text
Use https://<your-flowee-instance>/ to set Flowee up for this project.
```

## Quick start

Flowee is a Cloudflare Worker, or one process you run yourself ([below](#run-it-yourself-one-process-no-cloudflare)). On Cloudflare you need a Cloudflare account, `bun`, a GitHub or GitLab token and a Telegram bot. It runs in one
of two modes.

Your deployment's configuration goes into `flowee.config.local.json`: it is git-ignored, so the chat ids and URLs
in it never land in a commit. `bun run deploy` validates it, deploys the Worker with it (as the `FLOWEE_CONFIG`
secret; without the file, the committed `flowee.config.json` is used), and calls `<url>/setup`, where the bot
sets its own name, descriptions, commands, settings, photo and webhook, each only when changed. The mode follows
the document: managed when it has an `instance` section, else standalone.

### Standalone: one preconfigured instance

The workspaces are fixed at deploy time. No setup happens in the chat.

```sh
git clone https://github.com/Nachtalb/flowee && cd flowee && bun install
$EDITOR flowee.config.local.json            # {"flowee": 1, "workspaces": [<the workspace document, see below>]}
bun run validate flowee.config.local.json   # the Worker's own validator; exit 0 = valid
```

Store every secret the document names (the first `secret put` creates the Worker), then deploy:

```sh
bunx wrangler secret put ACME_GITHUB_TOKEN       # a fine-grained token on the repositories (GitLab: api scope)
openssl rand -hex 32 | bunx wrangler secret put FLOWEE_KEY   # seals the webhook secrets Flowee makes
bunx wrangler secret put TELEGRAM_BOT_TOKEN
openssl rand -hex 32 | bunx wrangler secret put TG_WEBHOOK_SECRET
# the project key is stored as its SHA-256 only; the agents' machines keep the key itself
printf %s "$PROJECT_KEY" | sha256sum | cut -d' ' -f1 | bunx wrangler secret put ACME_KEY
bun run deploy                                   # deploy + GET <publicUrl>/setup
```

### Managed: workspaces set up in the chat

One instance serves many workspaces. Each user creates theirs with a setup wizard in the chat, with the instance bot
or with an own bot Flowee creates for the workspace.

1. Write `flowee.config.local.json` with the instance section: the bot's secret names and username, the public
   URL (`https://flowee.<subdomain>.workers.dev`), the owner's Telegram id, who may create workspaces
   ([docs/configuration.md](docs/configuration.md#instance)).
2. Store the secrets, each from stdin: the bot token and the webhook secret the document names, `FLOWEE_KEY` (seals
   the secrets entered in the chat; keep a copy, losing it makes them unreadable) and `FLOWEE_ADMIN_TOKEN` (the
   configuration API).
3. `bun run deploy`. It prints the `/setup` result: `name`, `description`, `short_description`, `commands`,
   `settings` (this also turns on bot management, for own bots), `photo`, `webhook`, each `set` or `current`.
4. In a private chat with the bot: `/setup`. The wizard asks for the bot, the repositories, the flow, where the cards
   go and the GitHub token, and hands over the project key once with a ready `.flowee.toml`; the agents create
   themselves with it.

Details: [docs/managed.md](docs/managed.md), [docs/telegram.md](docs/telegram.md).

### Run it yourself: one process, no Cloudflare

The same configuration document, served by one process on any machine. Without a public address the bot's updates
are fetched by polling and the trackers are polled; behind a reverse proxy with `FLOWEE_PUBLIC_URL` it gets webhooks
as on Cloudflare. Its data is one directory (a SQLite file per workspace).

The published image `ghcr.io/nachtalb/flowee:latest` (amd64 and arm64, FROM scratch, built from every push to
`main`; also tagged with the commit and with each `v*` version):

```sh
# Docker Compose: the document at ./flowee.json, each secret in ./secrets/<NAME>, the data in ./data
$EDITOR compose.yaml                                     # user: your `id -u`:`id -g`; the secrets' names
docker run --rm -v "$PWD/flowee.json:/config/flowee.json:ro" ghcr.io/nachtalb/flowee:latest validate /config/flowee.json
docker compose up -d

# or one command (Podman: --userns=keep-id:uid=65532,gid=65532 instead of --user)
docker run -d --name flowee --user "$(id -u):$(id -g)" -p 127.0.0.1:8787:8787 -v "$PWD/data:/data" \
  -v "$PWD/flowee.json:/config/flowee.json:ro" -v "$PWD/secrets:/run/secrets:ro" \
  -e FLOWEE_CONFIG_FILE=/config/flowee.json -e GITHUB_TOKEN_FILE=/run/secrets/GITHUB_TOKEN ghcr.io/nachtalb/flowee:latest

# from source instead: the image (docker build -t flowee .), or one executable
bun run compile -- --target bun-linux-x64 --outfile flowee
FLOWEE_CONFIG_FILE=flowee.json FLOWEE_DATA=./data GITHUB_TOKEN_FILE=secrets/GITHUB_TOKEN ./flowee
```

Every step (directories, ownership, secrets, Podman, Quadlet, `wslc`, checks): [INSTALL.md](INSTALL.md), section 5.
Configuration, the data directory, backup, upgrade, polling and webhooks: [docs/self-hosting.md](docs/self-hosting.md).

## Configuration

A workspace is one JSON document. A minimal, complete one:

```json
{
  "flowee": 1,
  "id": "acme",
  "flow": { "preset": "trunk" },
  "tracker": { "type": "github", "repos": ["acme/app"], "token": "ACME_GITHUB_TOKEN" },
  "agents": { "key": "ACME_KEY" },
  "owners": [{ "name": "Ann", "tracker": "ann", "chat": "123456789" }],
  "chat": {
    "type": "telegram", "token": "TELEGRAM_BOT_TOKEN", "webhookSecret": "TG_WEBHOOK_SECRET",
    "chatId": "123456789", "publicUrl": "https://flowee.acme.workers.dev"
  }
}
```

- A document never holds a secret, only its name (`ACME_GITHUB_TOKEN`). The values are Worker secrets, or sealed
  secrets in the managed mode.
- Several repositories in one workspace: tickets are written `alias#12`.
- Trackers: GitHub (`"type": "github"`, the default) and GitLab (`"type": "gitlab"`, gitlab.com or self-managed with
  `api`); one workspace may mix them per repository. GitLab's mapping and token scopes: [docs/gitlab.md](docs/gitlab.md).
- The chat can be a private chat, a group, or one topic of a forum group (`chat.topicId`).
- Every field, default and rule: [docs/configuration.md](docs/configuration.md);
  JSON Schema: [schema/workspace.schema.json](schema/workspace.schema.json).

### Ways of working: branching, versioning, more options

| Choice | Options | Switch |
|---|---|---|
| **Branching**, exactly one | **Single branch**: the agents commit straight to the main branch, the tester tests the main branch. **Feature branches**: one branch and one pull (merge) request per ticket, its checks green before the hand-off, merged on the tester's pass. | `pullRequests` off / on |
| **Versioning**, with either branching | Off, or on: the owner gets a test card only once a published version contains the ticket's code, the card says `📦 In <version> or later`, and the `tested` tag follows the tested tickets. | `releases` |
| **More options**, each on its own | UI review (needs the paths that count as UI), dependency tickets (needs a tracker with pull requests), security alert tickets (GitHub's Dependabot alerts), user feedback (triaged automatically, or by a human first). | `uiReview`, `dependencyTickets`, `securityAlertTickets`, `userFeedback` |

Two **named starting points** preset the switches of a new document: `trunk` starts as Single branch without
Versioning (`features: {"dependencyTickets": true}`), `pr-release` as Feature branches with Versioning (`features:
{"pullRequests": true, "releases": true, "dependencyTickets": true}`); both start with dependency tickets, except on a
tracker without pull requests. Both names load the same chart; a document's `features` are always its switches, so a
preset name never switches anything on by itself and every document written before keeps its meaning.

| Starting point (`flow.preset`) | Presets |
|---|---|
| `trunk` | Single branch, Versioning off, dependency tickets: `features: {"dependencyTickets": true}` |
| `pr-release` | Feature branches, Versioning, dependency tickets: `features: {"pullRequests": true, "releases": true, "dependencyTickets": true}` |

| Feature | Adds |
|---|---|
| `pullRequests` | Feature branches: a branch and a pull request per ticket; hand-off needs the checks green; `pass` merges (or the developer does). |
| `releases` | Versioning: which release contains a ticket; test cards held until it is released; a version line; a `tested` tag. |
| `uiReview` | A `pass` that changes the UI goes past the owner first. |
| `dependencyTickets` | One ticket per dependency pull request (Dependabot or Renovate); on in both starting points. |
| `securityAlertTickets` | One ticket per open security alert (GitHub's Dependabot alerts), also when no pull request fixes it; needs the token permission **Dependabot alerts: read**. |
| `userFeedback` | Tickets carrying the feedback label are triaged by the board automatically, or wait for a human first (`autoTriage`); formerly `untrustedReports`. |

What each one does in detail: [docs/flow-features.md](docs/flow-features.md). Your own states and rules: an extension file merged into the chart
([docs/flows.md](docs/flows.md), "Extending the flow"; `builtin:samples` is the shipped example).

## The client

`client/flowee.py` is one Python file (3.11+, standard library only). Copy it into the project repository and add a
`.flowee.toml` at its root:

```toml
url = "https://flowee.acme.workers.dev"
workspace = "acme"
key_file = "~/.secrets/flowee/{workspace}/key"           # the project key (or FLOWEE_TOKEN)
agent = "dev1"                                            # this clone's agent (or FLOWEE_AS)

[[gates]]
name = "test"
cmd = ["bun", "run", "test"]
```

| Role | Commands |
|---|---|
| everyone | `whoami`, `queue`, `show N`, `next`, `heartbeat N`, `release N`, `file TITLE` |
| the project key | `roles` (the agent types the flow offers), `agents`, `agents add ROLE [NAME]` (idempotent), `agents rename OLD NEW`, `agents pause\|resume\|remove NAME` |
| developer | `gates`, `commit N MSG`, `push`, `handoff N`, `stuck N`; with pull requests `branch N`, `pr N`, `checks N`, `merge N` |
| tester | `gates`, `pass N [--owner-check]`, `fail N`, `stuck N` |
| board | `triage N`, `spec N`, `sendback N`, `rework N`, `retest N`, `escalate N`, `approve N`, `drop N`, `postpone N`, `resume N`; `needsamples N`, `checked N` |
| sampler | `found N PATH…`, `unobtainable N` |
| owner | `answer N` (usually through the chat) |

One project key per workspace, no agent list in the configuration: each agent (or its scheduler) runs `flowee.py
agents add <role> <name>` at the start of its runs and then acts with the key and its name, which its claims hang
on. Any key holder can act as any agent, so role separation is by convention; `agents.secrets: "per-agent"` gives
each agent its own secret where it must be enforced ([docs/api.md](docs/api.md#agents)).

Comments and bodies come on stdin. Exit codes: `0` ok, `1` failure, `2` refused, `3` `next` found nothing. `busy`
tells whether a clone has fresh uncommitted work. The full contract: [docs/api.md](docs/api.md).

How to run agents against Flowee (roles, one run, what a cheap pre-check looks at):
[docs/agents/](docs/agents/README.md). Agent skills for installing, using and configuring Flowee:
[skills/](skills/).

## Terminal interface

The owner's inbox, the setup wizard and the menu also run in a terminal: `flowee-tui`, a full-screen client for
the same cards, bar, answers and files, over SSH and in tmux, keyboard first, with the mouse where there is one.
A workspace can use Telegram, the terminal, or both at once (one conversation in two windows); with the terminal
alone Flowee needs no messenger at all.

![flowee-tui: the inbox beside a card, the bar with its keys](assets/tui.png)

```sh
bun run compile:tui                                   # in a clone: dist/flowee-tui, one executable
dist/flowee-tui --new-key                             # prints the digest to add as tui.people[].key
dist/flowee-tui --url https://flowee.acme.workers.dev # sign in and work the inbox (? lists every key)
```

Keys, pairing, several people, the setup in the terminal: [docs/tui.md](docs/tui.md). The protocol, for writing
another client: [docs/tui-protocol.md](docs/tui-protocol.md).

## Export and import

- Managed mode, in the chat: `/workspaces` has 📤 Export all, which sends your workspaces as a file; send a `.json` file to the bot (or tap
  📥 Import and paste it) to create or replace one. Only what is missing is asked afterwards.
- Managed mode, over HTTP: `PUT /admin/workspaces/<id>` with the document, `PUT …/secrets` with the values
  ([docs/api.md](docs/api.md#configuration-api-managed-mode)).
- Standalone: edit `flowee.config.local.json` and `bun run deploy` again.

Exports never contain a secret.

## Documentation

| Topic | Where |
|---|---|
| The terminal interface: keys, pairing, people | [docs/tui.md](docs/tui.md) |
| The terminal client protocol | [docs/tui-protocol.md](docs/tui-protocol.md) |
| The agents' HTTP API and the client | [docs/api.md](docs/api.md) |
| What every instance serves (root document, skills, docs, bundle, `POST /validate`) | [docs/api.md](docs/api.md#public-material-and-validation-no-authentication) |
| Configuration and secrets | [docs/configuration.md](docs/configuration.md) |
| GitLab: concepts, token scopes, what differs | [docs/gitlab.md](docs/gitlab.md) |
| Webhooks: events, permissions, health, manual setup | [docs/webhooks.md](docs/webhooks.md) |
| Statecharts, guards, actions | [docs/flows.md](docs/flows.md) |
| Feature catalogue | [docs/flow-features.md](docs/flow-features.md) |
| The chat interface | [docs/envoy.md](docs/envoy.md), [docs/telegram.md](docs/telegram.md) |
| Managed mode, wizard, import | [docs/managed.md](docs/managed.md) |
| Installing, every variant, step by step | [INSTALL.md](INSTALL.md) |
| Self-hosting: the executable, Docker, polling or webhooks | [docs/self-hosting.md](docs/self-hosting.md) |
| Running agents | [docs/agents/](docs/agents/README.md) |
| Ports and adapters (Discord, another tracker) | [docs/adapters.md](docs/adapters.md) |
| Building and changing Flowee | [CLAUDE.md](CLAUDE.md) |

## Licence

[MIT](LICENSE)
