// Who may do what in a managed instance: one table, a person's kinds against the actions (docs/managed.md, "Who may
// do what"). Every check of the chat, the terminal and /admin asks `may()`; nothing decides a right by itself.

/**
 * The kinds of person; one person can be several at once, and everyone is `anyone`. `owner`: `instance.owner`;
 * `creator`: `instance.creators` (default the owner), in the terminal a `manager` of `instance.tui.people`; `setUp`:
 * the one who set the workspace up; `manager`: the document's `managers`; `termManager`, `termMember`: the role in
 * the workspace's `tui.people` (for the setup seat: the instance's, and a terminal manager of any workspace);
 * `inbox`: `owners[].chat`; `admin`: whoever holds `FLOWEE_ADMIN_TOKEN`.
 */
export const KINDS = ["owner", "creator", "setUp", "manager", "termManager", "termMember", "inbox", "anyone", "admin"] as const;
export type Kind = (typeof KINDS)[number];

export const ACTIONS = [
  "setup",
  /** the terminal's seat "Setup and management" */
  "seat",
  /** a workspace's menu */
  "open",
  /** its configuration (the wizard's parts), its agents, its bot's access */
  "configure",
  /** a new project key, agent secret, bot token or webhook secret */
  "secrets",
  "pause",
  "delete",
  "export",
  /** a document imported over it */
  "import",
  "managers",
  "addManager",
  "removeManager",
  /** the terminal's people and their keys */
  "people",
  "redeem",
  "answer",
] as const;
export type Action = (typeof ACTIONS)[number];

const WS: Kind[] = ["setUp", "manager", "termManager"];

/** The table: who may each action. */
export const RIGHTS: Record<Action, readonly Kind[]> = {
  setup: ["owner", "creator", "admin"],
  seat: ["termManager", "termMember"],
  open: WS,
  configure: [...WS, "admin"],
  secrets: [...WS, "admin"],
  pause: WS,
  delete: [...WS, "admin"],
  export: [...WS, "admin"],
  import: [...WS, "admin"],
  managers: [...WS, "admin"],
  addManager: [...WS, "admin"],
  removeManager: [...WS, "admin"],
  people: [...WS, "admin"],
  redeem: ["anyone"],
  answer: ["inbox", "termManager", "termMember"],
};

export const may = (kinds: Iterable<Kind>, action: Action) => [...kinds].some((k) => RIGHTS[action].includes(k));

type People = { people: { key: string; role?: "member" | "manager" }[] };
/** The instance section's part the kinds read. */
export interface InstanceRights {
  owner: string;
  creators?: string[];
  tui?: People;
}
/** The workspace document's part the kinds read. */
export interface WorkspaceRights {
  managers?: string[];
  owners: { chat?: string }[];
  tui?: People;
}

/**
 * The kinds of a chat user (a chat user id) or a terminal person (`tui:<key digest>`), on the instance or on one
 * workspace (`ws`, with the one who set it up).
 */
export function kindsOf(user: string, inst: InstanceRights, ws?: { doc: WorkspaceRights; creator?: string }): Set<Kind> {
  const out = new Set<Kind>(["anyone"]);
  const key = user.startsWith("tui:") ? user.slice(4) : undefined;
  const role = (p?: People) => {
    const x = p?.people.find((y) => y.key === key);
    return x && (x.role ?? "member");
  };
  if (key) {
    if (role(inst.tui) === "manager") out.add("creator");
  } else {
    if (user === inst.owner) out.add("owner");
    if ((inst.creators ?? [inst.owner]).includes(user)) out.add("creator");
  }
  const mine = key ? role(ws ? ws.doc.tui : inst.tui) : undefined;
  if (mine === "manager") out.add("termManager");
  if (mine === "member") out.add("termMember");
  if (!ws) return out;
  if (ws.creator === user) out.add("setUp");
  if (!key && ws.doc.managers?.includes(user)) out.add("manager");
  if (!key && ws.doc.owners.some((o) => o.chat === user)) out.add("inbox");
  return out;
}
