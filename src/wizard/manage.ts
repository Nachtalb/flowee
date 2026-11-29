// The management menu (/workspaces), the welcome, export and import in the chat, chat-agnostic like the wizard it
// opens for edits and imports, and shown in the same living message. Buttons carry `m:` data; each press asks the
// rights table (src/core/rights.ts) for its action on its workspace.
import type { WorkspaceDoc } from "../config/document";
import type { Action } from "../core/rights";
import type { SyncStatus } from "../core/events";
import { btn, copyBtn, esc, facts, linkBtn, heading, option, options, question, row, text } from "../envoy/render";
import type { Block, Chat, ChatRef, View } from "../ports/chat";
import type { BotAccess } from "../ports/bots";
import type { AgentRow } from "../core/agents";
import { chatLabel, type Draft, extName, type Part, roleName, Wizard, type WizardHost, wayOf } from "./wizard";

export interface ManageHost extends WizardHost {
  /** The rights table (src/core/rights.ts) for the user: on the workspace `d`, or on the instance. */
  may(user: string, action: Action, d?: WorkspaceDoc): boolean;
  /** The terminal's people: a new one gets a key, handed over once; a removed one's key stops working. */
  addPerson?(id: string, role: "member" | "manager"): Promise<{ person: string; key: string }>;
  removePerson?(id: string, person: string): Promise<void>;
  /** A one-time code that makes whoever redeems it a manager of the workspace (24 hours, one use). */
  invite?(id: string, by: string): Promise<string>;
  /** Redeems an invite code: the workspace the user manages now (`already`: managed before, the code stays unused), or undefined for a used, expired or unknown code. */
  redeem?(code: string, user: string): Promise<{ id: string; already: boolean } | undefined>;
  /** A claim link's code: the draft over its pending workspace, bound to the user from now on, or one sentence why not. */
  claim?(code: string, user: string, username?: string): Promise<Draft | string>;
  /** The workspace's `managers`, rewritten. */
  setManagers?(id: string, managers: string[]): Promise<void>;
  /** A chat user's name, as last seen (undefined: never seen). */
  nameOf?(user: string): string | undefined;
  owned(user: string): WorkspaceDoc[];
  doc(id: string): WorkspaceDoc | undefined;
  owner(id: string): string | undefined;
  paused(id: string): boolean;
  setPaused(id: string, paused: boolean): Promise<void>;
  remove(id: string): Promise<void>;
  /** A new secret for one agent; only its fingerprint is kept. */
  rotate(id: string, instance: string): Promise<string>;
  /** One agent the document names goes: its secret stops working and the tickets it holds go back to the queue. */
  removeAgent(id: string, instance: string): Promise<void>;
  /** A new project key (a workspace without one gets it now); only its fingerprint is kept. */
  rotateKey(id: string): Promise<string>;
  /** The workspace's agents, after removing or pausing one created with the key. */
  agents(id: string, change?: { name: string; remove?: boolean; paused?: boolean }): Promise<AgentRow[]>;
  /** A new token for the workspace's own bot (the old one stops working). */
  replaceBotToken(id: string): Promise<void>;
  access(id: string): Promise<BotAccess>;
  setAccess(id: string, a: BotAccess): Promise<void>;
  /** Problems of a document, one sentence each starting with its JSON path. */
  validate(doc: unknown): string[];
  /** The next message of the user is a configuration to import (or no longer is). */
  expectImport(user: string, on: boolean): void;
  /** Webhooks or polling per repository (src/core/events.ts). */
  sync?(id: string): Promise<SyncStatus>;
  /** A hook set up by hand: its URL and a new secret (shown once), where to paste them, the permission instead. */
  manualHook?(id: string, alias: string): Promise<{ url: string; secret: string; where: string; permission: string }>;
}

/** The lines and the button the workspace screen shows for webhooks; also what another chat front end renders. */
export function instantUpdates(s: SyncStatus) {
  const off = s.repos.filter((r) => r.mode === "poll");
  const line = !off.length
    ? "⚡ Instant updates: on"
    : s.webhooks === "off"
      ? "⚡ Instant updates: off (sync.webhooks is off); the tracker is checked every minute"
      : `⚡ Instant updates: off for ${off.map((r) => esc(r.alias)).join(", ")} (${esc(off[0].reason ?? "")}); the tracker is checked every minute`;
  return { line, offer: s.webhooks !== "off" && off.length > 0, off };
}

const b = (label: string, data: string) => btn(label, `m:${data}`);
const code = (s: string) => `<code>${esc(s)}</code>`;
const back = (id: string) => b("« Back", `ws:${id}`);
const mine = (): Block => row(b("📂 My workspaces", "list"));
/** The action of a menu button on a workspace (any other: opening it). */
const ACTION: Record<string, Action> = {
  ppl: "people",
  ppladd: "people",
  pplrm: "people",
  mg: "managers",
  mgadd: "addManager",
  mgrm: "removeManager",
  edit: "configure",
  ag: "configure",
  agp: "configure",
  agrm: "configure",
  acc: "configure",
  rot: "secrets",
  key: "secrets",
  tok: "secrets",
  hook: "secrets",
  exp: "export",
  pause: "pause",
  resume: "pause",
  del: "delete",
};

export class Manager {
  constructor(
    private wizard: Wizard,
    private host: ManageHost,
    private chat: Chat,
  ) {
    // a part changed from the workspace's screen returns there, saved or not
    wizard.returnTo = (u, at, id, note) => {
      const d = this.host.doc(id);
      return d ? this.workspace(u, at, d, note) : this.list(u, at);
    };
  }

  private show(user: string, at: ChatRef, view: View, bottom = false) {
    return this.wizard.living.show(user, at, view, bottom);
  }

  /** What Flowee is, and the way in. */
  welcome(user: string, at: ChatRef, bottom = true) {
    const has = this.host.owned(user).length > 0;
    return this.show(
      user,
      at,
      [
        heading("👋", "Welcome to Flowee"),
        text("Flowee runs a ticket flow for teams of AI agents on your GitHub or GitLab repositories. The tests, questions and decisions that need you arrive here as cards, and you answer them by replying."),
        text("A <b>workspace</b> is one project: its repositories, its agents and the chat where its tickets appear."),
        row(btn("🚀 Set up a workspace", "w:new")),
        row(...(has ? [b("📂 My workspaces", "list")] : []), b("📥 Import a configuration", "import")),
      ],
      bottom,
    );
  }

  /** A plain message in the general area of a private chat whose workspaces each have their own thread. */
  threads(at: ChatRef, names: string[]) {
    return this.chat.view(at, [
      heading("💬", "Here you manage your workspaces"),
      text(`This area is for /setup and /workspaces; each workspace's tickets live in its own thread: ${names.map((n) => `<b>${esc(n)}</b>`).join(", ")}.`),
    ]);
  }

  /** `/setup` or `/workspaces` typed in a workspace's own thread: that workspace's screen, no list. */
  async open(user: string, at: ChatRef, id: string) {
    const d = this.mine(user, id, "open");
    if (d) return this.workspace(user, at, d, undefined, true);
    await this.show(user, at, [heading("⚠️", "Not yours to manage"), text(`Only the people who manage ${code(id)} can change it; ask the one who set it up.`)], true);
  }

  /** Asks for a configuration: the next file or pasted message is imported. */
  importPrompt(user: string, at: ChatRef, bottom = false) {
    this.host.expectImport(user, true);
    return this.show(
      user,
      at,
      [heading("📥", "Import a configuration"), text(`Send the ${code(".json")} file, or paste the configuration.`), row(b("✖ Cancel", "noimport"))],
      bottom,
    );
  }

  async list(user: string, at: ChatRef, bottom = false) {
    const ws = this.host.owned(user);
    if (!ws.length)
      return this.show(
        user,
        at,
        [heading("📂", "Your workspaces"), text("You have none yet."), row(btn("🚀 Set up a workspace", "w:new"), b("📥 Import", "import"))],
        bottom,
      );
    return this.show(
      user,
      at,
      [
        heading("📂", "Your workspaces"),
        {
          table: {
            head: ["Workspace", "Repositories", "State", ""],
            rows: ws.map((w) => ({
              cells: [esc(w.id), esc(w.tracker.repos.map((r) => (typeof r === "string" ? r : r.repo)).join(", ")), this.host.paused(w.id) ? "⏸ paused" : "▶ running"],
              buttons: [{ label: "Open", data: `m:ws:${w.id}`, style: "primary" as const }],
            })),
          },
        },
        row(btn("🚀 New workspace", "w:new"), b("📥 Import", "import"), b("📤 Export all", "exportall")),
      ],
      bottom,
    );
  }

  private mine(user: string, id: string, action: Action) {
    const d = this.host.doc(id);
    return d && this.host.may(user, action, d) ? d : undefined;
  }

  private where(user: string, d: WorkspaceDoc) {
    const c = d.chat;
    if (!c) return d.tui ? "in the terminal (flowee-tui)" : "nowhere: used through its API only";
    if (c.chatId === user) return c.managed ? `your private chat with ${c.username ? `@${esc(c.username)}` : "its bot"}` : "your private chat with this bot";
    return chatLabel(c.chatId, c.topicId);
  }

  /** One workspace: what it is, and everything that can be done with it. */
  private async workspace(user: string, at: ChatRef, d: WorkspaceDoc, note?: string, bottom = false) {
    const sync = await this.host.sync?.(d.id).catch(() => undefined);
    const agents = await this.host.agents(d.id).catch(() => []);
    const hooks = sync && instantUpdates(sync);
    const own = !!d.chat?.managed;
    const paused = this.host.paused(d.id);
    const edit = (step: Part) => b("✏️ Change", `edit:${d.id}:${step}`);
    // in its own thread a workspace's screen stands alone; the general area lists them all
    const inThread = at.topic !== undefined && d.chat?.chatId === at.chat && d.chat.topicId === at.topic;
    return this.show(user, at, [
      heading("📂", code(d.id), paused ? "⏸ paused" : "▶ running"),
      ...(note ? [text(note)] : []),
      facts([
        { cells: ["📦 Repositories", d.tracker.repos.map((r) => code(typeof r === "string" ? r : r.repo)).join(", ")], buttons: [edit("repos")] },
        ...(d.chat ? [["🤖 Bot", own ? `its own${d.chat?.username ? `, @${esc(d.chat.username)}` : ""}` : "this bot"]] : []),
        { cells: ["🔀 Way of working", wayOf(d.features)], buttons: [edit("flow")] },
        d.chat || !d.tui ? { cells: ["💬 Tickets appear", this.where(user, d)], buttons: [edit("bind")] } : ["💬 Tickets appear", this.where(user, d)],
        ...(this.host.invite && !this.host.terminal ? [{ cells: ["🧑‍💼 Managers", this.team(d).map(([u]) => esc(this.nameOf(u))).join(", ")], buttons: [b("🧑‍💼 Managers", `mg:${d.id}`)] }] : []),
        ...(d.tui ? [{ cells: ["🖥 Terminal people", d.tui.people.map((p) => esc(p.name ?? p.id)).join(", ")], buttons: [b("👥 People", `ppl:${d.id}`)] }] : []),
        { cells: [`🔑 ${this.host.trackerName(d.tracker.type)} token`, "never shown"], buttons: [edit("credential")] },
        { cells: ["👥 Agents", agents.map((a) => esc(a.name)).join(", ") || "none yet: they create themselves with the project key"], buttons: [b("👥 Agents", `ag:${d.id}`)] },
        { cells: ["🧩 Custom steps", (d.extensions ?? []).map((e) => code(extName(e))).join(", ") || "none"], buttons: [edit("ext")] },
        ...(hooks ? [hooks.offer ? { cells: ["⚡ Instant updates", hooks.line.replace(/^⚡ Instant updates: /, "")], buttons: [b("⚡ Turn on", `hook:${d.id}`)] } : ["⚡ Instant updates", hooks.line.replace(/^⚡ Instant updates: /, "")]] : []),
      ]),
      options(
        option("🗝 New project key", "Your agents get a new key, handed over as a file; the old one stops working at once.", b("🗝 New key", `key:${d.id}`)),
        ...(d.roles?.length ? [option("🔑 New agent secret", "An agent the configuration names gets a new secret; its old one stops working.", b("🔑 New secret", `rot:${d.id}`))] : []),
        ...(own
          ? [
              option("♻️ New bot token", "The bot gets a new token; the old one stops working.", b("♻️ New token", `tok:${d.id}`)),
              option("🔐 Who may use the bot", "Anyone, or only the people you allow.", b("🔐 Open", `acc:${d.id}`)),
            ]
          : []),
        option("📤 Export", "The configuration without secrets, as a file to edit and import again.", b("📤 Export", `exp:${d.id}`)),
        paused
          ? option("▶ Resume", "The agents' API and the chat work again.", b("▶ Resume", `resume:${d.id}`))
          : option("⏸ Pause", "The agents' API answers that it is paused, and the chat stays quiet.", b("⏸ Pause", `pause:${d.id}`)),
        option("🗑 Delete", "Its configuration, secrets and state go; the repositories stay.", b("🗑 Delete", `del:${d.id}`)),
      ),
      ...(inThread ? [] : [row(b("« All workspaces", "list"))]),
    ], bottom);
  }

  /** The agents: who exists, its role, when it was last seen and what it holds; pause or remove one. */
  private async agents(user: string, at: ChatRef, d: WorkspaceDoc, note?: string) {
    const list = await this.host.agents(d.id);
    const seen = (ms?: number) => (ms ? `seen ${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC` : "never seen");
    return this.show(user, at, [
      heading("👥", "Agents", code(d.id)),
      text(`Agents add themselves with the project key (${code("flowee.py agents add")}).`),
      ...(note ? [text(note)] : []),
      ...(list.length
        ? [
            options(
              ...list.map((a) =>
                option(
                  `${a.paused ? "⏸ " : ""}${esc(a.name)}`,
                  `${roleName(a.role)} · ${seen(a.seen)} · ${a.holds.length ? `holds ${a.holds.map(esc).join(", ")}` : "holds nothing"}`,
                  ...(a.source === "api" ? [a.paused ? b("▶ Resume", `agp:${d.id}:${a.name}`) : b("⏸ Pause", `agp:${d.id}:${a.name}`)] : []),
                  b("➖ Remove", `agrm:${d.id}:${a.name}`),
                ),
              ),
            ),
          ]
        : [text("None yet: an agent runs <code>flowee.py roles</code>, then <code>flowee.py agents add &lt;role&gt; &lt;name&gt;</code>.")]),
      row(back(d.id)),
    ]);
  }

  private nameOf(user: string) {
    return this.host.nameOf?.(user) ?? user;
  }

  /** The creator first (true), then the document's managers. */
  private team(d: WorkspaceDoc): [string, boolean][] {
    const owner = this.host.owner(d.id);
    return [...(owner ? [[owner, true] as [string, boolean]] : []), ...(d.managers ?? []).filter((m) => m !== owner).map((m) => [m, false] as [string, boolean])];
  }

  /** Who manages the workspace: the creator (never removable), the managers, and an invite link for one more. */
  private managers(user: string, at: ChatRef, d: WorkspaceDoc, note?: string) {
    return this.show(user, at, [
      heading("🧑‍💼", `Who manages ${code(d.id)}`),
      ...(note ? [text(note)] : []),
      facts(this.team(d).map(([u, creator]) => ({ cells: [esc(this.nameOf(u)), creator ? "set it up" : "manager"], buttons: creator ? [] : [b("➖ Remove", `mgrm:${d.id}:${u}`)] }))),
      options(option("➕ Add a manager", "A link for one person, valid for 24 hours.", b("➕ Add", `mgadd:${d.id}`))),
      row(back(d.id)),
    ]);
  }

  /** `/start <code>` of an invite link: the user manages the workspace now, or one sentence why not. */
  async redeem(user: string, at: ChatRef, invite: string) {
    const r = await this.host.redeem?.(invite, user);
    if (!r) return this.show(user, at, [heading("⚠️", "Invite not valid"), text("This invite is used up or expired; ask a manager of the workspace for a new one."), mine()], true);
    const { id } = r;
    if (r.already)
      return this.show(user, at, [heading("🧑‍💼", `You already manage ${code(id)}`), text("The link still works once, for the person it is meant for."), row(b("📂 Open it", `ws:${id}`))], true);
    return this.show(
      user,
      at,
      [heading("🧑‍💼", `You manage ${code(id)} now`), text("Its configuration, secrets, agents and managers are yours to change too; its tickets are still answered where its inbox is."), row(b("📂 Open it", `ws:${id}`))],
      true,
    );
  }

  /** `/start <code>` of a claim link: the wizard over the workspace an agent prepared, or one sentence why not. */
  async claim(user: string, at: ChatRef, link: string, username?: string) {
    const r = (await this.host.claim?.(link, user, username)) ?? "This link is no longer valid; ask for a new one.";
    if (typeof r === "string") return this.show(user, at, [heading("⚠️", "Workspace not claimed"), text(esc(r)), mine()], true);
    await this.wizard.over(user, at, r, undefined, undefined, {
      lead: [text(`📥 An agent prepared ${code(r.id ?? "")}. I ask only for what is missing, then you confirm.`)],
      bottom: true,
    });
  }

  /** Who can use the workspace in the terminal: each person a row with its own button, adding one makes a key. */
  private people(user: string, at: ChatRef, d: WorkspaceDoc, note?: string) {
    const ppl = d.tui?.people ?? [];
    return this.show(user, at, [
      heading("👥", "Who can use this workspace", code(d.id)),
      text("Each person signs in to the terminal (flowee-tui) with a key of their own; managers also manage the workspace here."),
      ...(note ? [text(note)] : []),
      options(
        ...ppl.map((p) => option(esc(p.name ?? p.id), p.role === "manager" ? "manager" : "member", ...(ppl.length > 1 ? [b("➖ Remove", `pplrm:${d.id}:${p.id}`)] : []))),
        ...(this.host.addPerson
          ? [
              option("➕ Add a member", "Answers the inbox: a new key, handed over as a file.", b("➕ Member", `ppladd:${d.id}:member`)),
              option("➕ Add a manager", "Answers and manages the workspace.", b("➕ Manager", `ppladd:${d.id}:manager`)),
            ]
          : []),
      ),
      row(back(d.id)),
    ]);
  }

  /** A management button; null when the data is not the menu's, else the toast for the press (if any). */
  async press(user: string, at: ChatRef, data: string, message?: number): Promise<string | undefined | null> {
    if (!data.startsWith("m:")) return null;
    // the button under a key file deletes that file's message, never the living one
    if (data === "m:rmfile") {
      if (message === undefined) return;
      return this.chat.remove(at, message).then(
        () => "🗑 Deleted from the chat",
        () => "⚠️ Telegram did not let me delete it (it may be older than two days); delete it yourself.",
      );
    }
    const [k, id, v, w] = data.slice(2).split(":");
    if (k === "list") {
      await this.list(user, at);
      return;
    }
    if (k === "import") {
      await this.importPrompt(user, at);
      return;
    }
    if (k === "exportall") {
      await this.exportAll(user, at);
      return;
    }
    if (k === "noimport") {
      this.host.expectImport(user, false);
      await this.welcome(user, at, false);
      return;
    }
    const d = this.mine(user, id, ACTION[k] ?? "open");
    if (!d) {
      const exists = !!this.host.doc(id);
      await this.show(user, at, [
        heading("⚠️", exists ? "Not yours to manage" : "Workspace not found"),
        text(exists ? `Only the people who manage ${code(id)} can change it; ask the one who set it up.` : "That workspace no longer exists."),
        mine(),
      ]);
      return;
    }
    switch (k) {
      case "ws":
        await this.workspace(user, at, d);
        return;
      case "ppl":
      case "ppladd":
      case "pplrm": {
        if (k === "ppladd" && this.host.addPerson) {
          const { person, key } = await this.host.addPerson(id, v === "manager" ? "manager" : "member");
          // the key exists only in this file: whoever adds the person hands it over
          const sent = this.chat.sendFile && (await this.chat.sendFile(at, `flowee-${id}-${person}.key`, `${key}\n`, `🔑 The key of ${person}: shown only this once.`).then(() => true, () => false));
          const fresh = this.host.doc(id) as WorkspaceDoc;
          await this.people(user, at, fresh, sent ? `${person} was added; the key file above is the only copy: hand it over (flowee-tui --key-file &lt;file&gt;).` : `${person} was added with the key ${code(key)} (shown only this once).`);
          return;
        }
        if (k === "pplrm" && w === "yes" && this.host.removePerson) {
          await this.host.removePerson(id, v);
          await this.people(user, at, this.host.doc(id) as WorkspaceDoc, `${esc(v)} was removed; their key no longer opens ${code(id)}.`);
          return;
        }
        if (k === "pplrm")
          return void (await this.show(user, at, [
            heading("👥", `Remove ${esc(v)}?`, code(id)),
            text("Their key stops opening this workspace at once; their answers stay on the tickets."),
            row(b("➖ Remove", `pplrm:${id}:${v}:yes`), b("« Back", `ppl:${id}`)),
          ]));
        await this.people(user, at, d);
        return;
      }
      case "mg":
        await this.managers(user, at, d);
        return;
      case "mgadd": {
        if (!this.host.invite || !this.host.botUsername) return;
        const link = `https://t.me/${this.host.botUsername}?start=${await this.host.invite(id, user)}`;
        await this.show(user, at, [
          heading("🧑‍💼", "Add a manager", code(id)),
          text(`Send this link to the person: when they open it and press Start, they manage ${code(id)}. It works once, for 24 hours.`),
          text(code(link)),
          row(linkBtn("🔗 Open the link", link), copyBtn("📋 Copy", link)),
          row(b("« Back", `mg:${id}`)),
        ]);
        return;
      }
      case "mgrm": {
        if (v === this.host.owner(id)) return void (await this.managers(user, at, d, `⚠️ The one who set ${code(id)} up always manages it.`));
        if (!v || !d.managers?.includes(v)) return void (await this.managers(user, at, d, `⚠️ ${esc(v ?? "")} does not manage ${code(id)}.`));
        if (w !== "yes")
          return void (await this.show(user, at, [
            heading("➖", `Remove ${esc(this.nameOf(v))}?`, code(id)),
            text(`They can no longer change ${code(id)}; its inbox and their answers stay.`),
            row(b("➖ Remove", `mgrm:${id}:${v}:yes`), b("« Back", `mg:${id}`)),
          ]));
        await this.host.setManagers?.(id, d.managers.filter((m) => m !== v));
        await this.managers(user, at, this.host.doc(id) ?? d, `➖ ${esc(this.nameOf(v))} no longer manages ${code(id)}.`);
        return "➖ Manager removed";
      }
      case "edit": {
        const draft = this.host.draftOf(d);
        draft.replaces = d.id;
        await this.wizard.over(user, at, draft, v);
        return;
      }
      case "rot":
        if (!v || !d.roles?.some((r) => r.instance === v)) {
          await this.show(user, at, [
            heading("🔑", "New agent secret", code(id)),
            question("Which agent gets a new secret?"),
            text("Its old secret stops working at once."),
            options(...(d.roles ?? []).map((r) => option(esc(r.instance), esc(r.role), b("🔑 New secret", `rot:${id}:${r.instance}`)))),
            row(back(id)),
          ]);
          return;
        }
        await this.show(user, at, [heading("🔑", `New secret for ${code(v)}`), text("It is in the file below, <b>shown only this once</b>, with the line that stores it on the agent's machine. The old one no longer works."), row(back(id))]);
        await this.wizard.handOver(at, id, { [v]: await this.host.rotate(id, v) });
        return "🔑 New secret below";
      case "key":
        if (v !== "yes") {
          await this.show(user, at, [
            heading("🗝", "New project key", code(id)),
            question("Replace the project key?"),
            text("Every agent using the old key stops working at once, until the new key is stored where it runs."),
            row(b("🗝 Make a new key", `key:${id}:yes`), back(id)),
          ]);
          return;
        }
        await this.show(user, at, [heading("🗝", "New project key", code(id)), text("It is in the file below, <b>shown only this once</b>, with the line that stores it where your agents run. The old one no longer works."), row(back(id))]);
        await this.wizard.handOver(at, id, { key: await this.host.rotateKey(id) });
        return "🗝 New key below";
      case "ag":
        await this.agents(user, at, d);
        return;
      case "agp": {
        const a = (await this.host.agents(id)).find((x) => x.name === v && x.source === "api");
        if (!a) return void (await this.agents(user, at, d, `⚠️ There is no agent ${code(v ?? "")} to pause.`));
        await this.host.agents(id, { name: v, paused: !a.paused });
        await this.agents(user, at, d, a.paused ? `▶ ${code(v)} works again.` : `⏸ ${code(v)} is paused: its commands are refused until you resume it; its tickets keep their claim until the lease runs out.`);
        return a.paused ? "▶ Resumed" : "⏸ Paused";
      }
      case "agrm": {
        const a = (await this.host.agents(id)).find((x) => x.name === v);
        if (!a) return void (await this.agents(user, at, d, `⚠️ There is no agent ${code(v ?? "")}.`));
        if (w !== "yes")
          return void (await this.show(user, at, [
            heading("➖", `Remove ${code(a.name)}?`, code(id)),
            text("It stops working at once, and the tickets it holds go back to their queues; the other agents are not touched."),
            row(b("➖ Remove it", `agrm:${id}:${a.name}:yes`), b("« Back", `ag:${id}`)),
          ]));
        if (a.source === "document") await this.host.removeAgent(id, a.name);
        else await this.host.agents(id, { name: a.name, remove: true });
        await this.agents(user, at, this.host.doc(id) ?? d, `➖ ${code(a.name)} is removed; its tickets go back to their queues.`);
        return "➖ Agent removed";
      }
      case "exp":
        if (this.chat.sendFile) await this.chat.sendFile(at, `${id}.flowee.json`, `${JSON.stringify(d, null, 2)}\n`, "📤 The configuration, without secrets: edit it and send it back to import it.");
        return "📤 Sent below";
      case "tok":
        await this.host.replaceBotToken(id);
        await this.workspace(user, at, d, "♻️ The bot has a new token; the old one no longer works.");
        return "♻️ New token";
      case "acc": {
        const a = await this.host.access(id);
        if (v === "toggle") {
          await this.host.setAccess(id, { restricted: !a.restricted, users: a.users });
          a.restricted = !a.restricted;
        }
        await this.show(user, at, [
          heading("🔐", "Who may use the bot", code(id)),
          options(
            option(
              `${a.restricted ? "✅" : "⬜"} Only me`,
              a.restricted ? `Only you${a.users.length ? ` and ${a.users.length} more people` : ""} can start the bot.` : "Anyone can start the bot; it answers only the workspace's owners.",
              b(a.restricted ? "Switch off" : "Switch on", `acc:${id}:toggle`),
            ),
          ),
          row(back(id)),
        ]);
        return;
      }
      case "hook": {
        const s = await this.host.sync?.(id);
        const off = s ? instantUpdates(s).off : [];
        const r = off.find((x) => x.alias === v);
        if (!r || !this.host.manualHook) {
          const need = off.find((x) => x.missing)?.missing;
          await this.show(user, at, [
            heading("⚡", "Turn on instant updates", code(id)),
            text(
              need
                ? `Flowee sets up the tracker's webhook itself when its token has ${esc(need)}. Give the token that permission (✏️ Change beside the token) and it switches on within half an hour.`
                : "Flowee could not set up the tracker's webhook itself; it checks the tracker every minute until it can.",
            ),
            text("Or add the webhook by hand: pick the repository, paste the address and the secret it shows into the tracker."),
            options(...off.map((x) => option(`🔗 ${esc(x.alias)}`, code(x.repo), b("🔗 By hand", `hook:${id}:${x.alias}`)))),
            row(back(id)),
          ]);
          return;
        }
        const m = await this.host.manualHook(id, r.alias);
        await this.show(user, at, [
          heading("⚡", `Webhook for ${code(r.repo)}`),
          text(`In ${esc(m.where)}, add a webhook with:`),
          facts([
            ["Address", code(m.url)],
            ["Secret", `${code(m.secret)} (<b>shown only this once</b>)`],
            ["Events", "issues, comments, pushes, pull or merge requests, checks or pipelines, releases"],
          ]),
          text("Instant updates switch on with its first delivery; until then the tracker is checked every minute."),
          row(back(id)),
        ]);
        return "⚡ Webhook details below";
      }
      case "pause":
      case "resume":
        await this.host.setPaused(id, k === "pause");
        await this.workspace(
          user,
          at,
          d,
          k === "pause" ? "⏸ Paused: the agents' API answers that it is paused, and the chat stays quiet until you resume it." : "▶ Running again.",
        );
        return k === "pause" ? "⏸ Paused" : "▶ Running";
      case "del":
        if (v !== "yes") {
          await this.show(user, at, [
            heading("🗑", `Delete ${code(id)}?`),
            text("Its configuration, secrets and stored state go for good; the repositories and their issues stay."),
            row(b("🗑 Delete it", `del:${id}:yes`), b("« Keep it", `ws:${id}`)),
          ]);
          return;
        }
        await this.host.remove(id);
        await this.show(user, at, [heading("🗑", `${code(id)} is deleted`), text("The repositories and their issues are untouched."), mine()]);
        return "🗑 Deleted";
    }
    return;
  }

  /** All the user's workspaces as one configuration file. */
  async exportAll(user: string, at: ChatRef) {
    const ws = this.host.owned(user);
    if (!ws.length || !this.chat.sendFile) return this.list(user, at, true);
    await this.chat.sendFile(at, "flowee.json", `${JSON.stringify({ flowee: 1, workspaces: ws }, null, 2)}\n`, "📤 Your workspaces, without secrets.");
  }

  /**
   * A configuration sent as a file or pasted: validated, every problem reported with its JSON path in the living
   * message; a valid one opens the wizard, which asks only for what is still missing (secrets, the bot, the chat).
   */
  async importText(user: string, at: ChatRef, text0: string) {
    const refuse = (problems: string[]) => {
      this.host.expectImport(user, true);
      return this.show(user, at, [
        heading("⚠️", "Not imported"),
        text(problems.length > 1 ? `The configuration has ${problems.length} problems:` : "The configuration has a problem:"),
        facts(problems.map((x) => [esc(x)])),
        text("Fix it and send it again; nothing was changed."),
        row(b("✖ Cancel", "noimport")),
      ]);
    };
    let raw: unknown;
    try {
      raw = JSON.parse(text0);
    } catch (e) {
      return refuse([`$: is not JSON (${e instanceof Error ? e.message : String(e)}).`]);
    }
    const many = !!raw && typeof raw === "object" && "workspaces" in raw;
    const docs = (many ? ((raw as { workspaces: unknown[] }).workspaces ?? []) : [raw]) as WorkspaceDoc[];
    const problems = many && !Array.isArray((raw as { workspaces: unknown }).workspaces) ? ["$.workspaces: must be an array."] : [];
    docs.forEach((d, i) => {
      const p = many ? `$.workspaces[${i}]` : "$";
      problems.push(...this.host.validate(d).map((e) => e.replace(/^\$/, p)));
      const old = d && typeof d.id === "string" ? this.host.doc(d.id) : undefined;
      if (old && !this.host.may(user, "import", old)) problems.push(`${p}.id: '${d.id}' belongs to someone else; choose another id.`);
    });
    if (!docs.length) problems.push("$.workspaces: must have at least 1 item(s).");
    if (problems.length) return refuse(problems);
    for (const d of docs) {
      const why = this.host.refusal(user, d.id);
      if (why) return refuse([why]);
    }
    this.host.expectImport(user, false);
    const lines = docs.map((d) => `${this.host.doc(d.id) ? "replace" : "create"} ${code(d.id)}`);
    const [first, ...rest] = docs;
    await this.wizard.over(user, at, this.host.draftOf(first), undefined, rest, {
      lead: [text(`📥 The configuration is valid and will ${lines.join(", ")}. I ask only for what is missing, then you confirm.`)],
    });
  }
}
