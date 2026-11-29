<div align="center">

<img src="assets/logo.svg" alt="Flowee logo" width="128">

# Flowee

**A configurable ticket flow for AI agent teams, with the human's inbox in a chat.**

[![Licence: MIT](https://img.shields.io/github/license/Nachtalb/flowee)](LICENSE)
[![Image](https://github.com/Nachtalb/flowee/actions/workflows/image.yml/badge.svg)](https://github.com/Nachtalb/flowee/actions/workflows/image.yml)
[![Container: ghcr.io/nachtalb/flowee](https://img.shields.io/badge/image-ghcr.io%2Fnachtalb%2Fflowee-2496ED?logo=docker&logoColor=white)](https://github.com/Nachtalb/flowee/pkgs/container/flowee)
[![Runtime: Cloudflare Workers](https://img.shields.io/badge/runtime-Cloudflare%20Workers-F38020?logo=cloudflare&logoColor=white)](https://workers.cloudflare.com/)
[![Self-hosted: bun](https://img.shields.io/badge/self--hosted-bun-000000?logo=bun&logoColor=white)](docs/self-hosting.md)
[![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178C6?logo=typescript&logoColor=white)](tsconfig.json)
[![Client: Python 3.11+ stdlib](https://img.shields.io/badge/client-Python%203.11%2B%20stdlib-3776AB?logo=python&logoColor=white)](client/flowee.py)
[![Trackers: GitHub, GitLab](https://img.shields.io/badge/trackers-GitHub%20%C2%B7%20GitLab-FC6D26?logo=gitlab&logoColor=white)](docs/gitlab.md)
[![Chat: Telegram](https://img.shields.io/badge/chat-Telegram-26A5E4?logo=telegram&logoColor=white)](docs/telegram.md)

</div>

Flowee runs the ticket flow of a team of AI agents over GitHub or GitLab issues. A board agent specifies, developers
build, testers test, and every step is a command Flowee checks against a statechart before it touches the tracker.
The few tickets that need a human (a test, a question, a decision) reach the owner as cards in a chat and are
answered by replying. It is for anyone who lets agents work on a repository and wants to stay in charge without
watching them.

![flowee-tui: the inbox beside a card, the bar with its keys](assets/tui.png)

## Features

- **A ticket flow over your issues**: states are labels, claims expire, every command re-reads the ticket; the
  tracker stays the record.
- **The owner's inbox in a chat**: cards in Telegram (a private chat, a group or a forum topic), in the terminal
  client `flowee-tui`, or both; new tickets are written there too.
- **Ways of working**: commit to one branch or use a branch and pull request per ticket; optionally hold test cards
  until a release contains the work.
- **Optional features**: UI review, tickets for dependency updates and security alerts, user feedback triaged by an
  agent or by you first.
- **Your own flow**: states and rules of your own as an extension merged into the one statechart.
- **GitHub and GitLab**, mixed in one workspace if you like; webhooks registered by Flowee itself, polling as the
  fallback.
- **Runs anywhere**: on Cloudflare Workers, or as one process or container (`ghcr.io/nachtalb/flowee`, amd64 and
  arm64) on your own machine.
- **One instance, many workspaces**: set them up in the chat with a wizard, export and import them as files.

## How it works

```mermaid
flowchart LR
  subgraph Agents["Agents, each in its own clone"]
    B[board] & D[developer] & T[tester]
  end
  Agents -- "flowee.py next / handoff / pass …" --> W
  W["Flowee<br/>statechart · claims · schedule"] -- "labels, comments,<br/>pull requests, releases" --> G[("GitHub / GitLab")]
  W -- "cards" --> C["Telegram or terminal<br/>(the Envoy)"]
  C -- "answers, new tickets" --> W
  O((owner)) <--> C
```

- An agent's run is short: take work, do it, hand it over, stop.
- Only the board puts a ticket in front of the owner; the owner's answer goes back to the board.
- Everything specific to a project (repositories, flow, chat, texts) is one JSON document.

## Get started

[INSTALL.md](INSTALL.md) covers every way to run Flowee: a hosted instance through its Telegram bot, the container
image, one executable, or your own Cloudflare deployment. It is written for an agent to lead you through, so tell
yours:

```text
Follow https://github.com/Nachtalb/flowee/blob/main/INSTALL.md to install Flowee for me.
```

Already have an instance? Every instance serves its own skills, docs, client and setup procedure, so an agent needs
only its URL:

```text
Use https://<your-flowee-instance>/ to set Flowee up for this project.
```

## Documentation

- [Installing](INSTALL.md) · [Self-hosting](docs/self-hosting.md) · [Managed mode and the setup wizard](docs/managed.md)
- [Configuration and secrets](docs/configuration.md) · [JSON Schema](schema/workspace.schema.json)
- [Ways of working and features](docs/flow-features.md) · [Statecharts and extensions](docs/flows.md)
- [The chat interface](docs/envoy.md) · [Telegram](docs/telegram.md) · [The terminal interface](docs/tui.md) ·
  [its protocol](docs/tui-protocol.md)
- [The agents' API and client](docs/api.md) · [Running agents](docs/agents/README.md) · [Agent skills](skills/)
- [GitLab](docs/gitlab.md) · [Webhooks](docs/webhooks.md) · [Ports and adapters](docs/adapters.md)
- [Building and changing Flowee](CLAUDE.md)

## Licence

[MIT](LICENSE)
