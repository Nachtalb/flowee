#!/usr/bin/env python3
"""Tests for client/flowee.py: the remote commands against a local stand-in server, the local commit / push /
gates / busy steps in scratch repos only (each one's `origin` is asserted to be a scratch bare repo first)."""
import contextlib, io, json, os, re, shutil, socket, subprocess, sys, tempfile, threading, time, unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
sys.dont_write_bytecode = True
import flowee  # noqa: E402


class Server:
    """Answers each request from `replies` (path -> list of (status, body)); records what it got."""

    def __init__(self):
        self.got, self.replies = [], {}
        me = self

        class H(BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def go(self):
                raw = self.rfile.read(int(self.headers.get("Content-Length") or 0))
                me.got.append({"method": self.command, "path": self.path, "headers": dict(self.headers),
                               "body": json.loads(raw) if raw else None})
                q = me.replies.get(self.path.split("?")[0], [(200, {"ok": True})])
                status, body = q.pop(0) if len(q) > 1 else q[0]
                data = body if isinstance(body, bytes) else json.dumps(body).encode()
                self.send_response(status)
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            do_GET = do_POST = do_PATCH = do_DELETE = go

        self.srv = ThreadingHTTPServer(("127.0.0.1", 0), H)
        threading.Thread(target=self.srv.serve_forever, daemon=True).start()
        self.url = f"http://127.0.0.1:{self.srv.server_port}"


def call(*argv, stdin=""):
    out, err = io.StringIO(), io.StringIO()
    old = sys.stdin
    sys.stdin = io.StringIO(stdin)
    try:
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            rc = flowee.run(list(argv))
    finally:
        sys.stdin = old
    return rc, out.getvalue().strip(), err.getvalue().strip()


class Remote(unittest.TestCase):
    def setUp(self):
        self.s = Server()
        self.d = Path(tempfile.mkdtemp(prefix="flowee-remote-"))
        self.env = dict(os.environ)
        cfg = self.d / ".flowee.toml"
        (self.d / "secret-dev1").write_text("s-dev1\n")
        cfg.write_text(f'url = "{self.s.url}"\nworkspace = "acme"\ninstance = "dev1"\nsecret_file = "{self.d}/secret-{{instance}}"\n')
        for k in ("FLOWEE_URL", "FLOWEE_AS", "FLOWEE_TOKEN", "FLOWEE_WORKSPACE"):
            os.environ.pop(k, None)
        os.environ["FLOWEE_CONFIG"] = str(cfg)
        flowee._config = None
        self.saved = flowee.git, flowee.last_gates
        # handoff fetches origin: outside any repository it carries no `pushed` and touches no real clone
        self.cwd = os.getcwd()
        os.chdir(self.d)

    def tearDown(self):
        os.chdir(self.cwd)
        flowee.git, flowee.last_gates = self.saved
        os.environ.clear()
        os.environ.update(self.env)
        flowee._config = None
        self.s.srv.shutdown()
        self.s.srv.server_close()
        shutil.rmtree(self.d, ignore_errors=True)

    def test_url_workspace_secret_and_user_agent_come_from_the_config(self):
        self.s.replies["/w/acme/v1/whoami"] = [(200, {"ok": True, "instance": "dev1", "role": "developer"})]
        rc, out, _ = call("whoami")
        self.assertEqual((rc, json.loads(out)), (0, {"instance": "dev1", "role": "developer"}))
        h = self.s.got[0]["headers"]
        self.assertEqual(h["Authorization"], "Bearer s-dev1")
        self.assertEqual(h["User-Agent"], f"flowee/{flowee.VERSION}")
        os.environ.update(FLOWEE_TOKEN="other", FLOWEE_WORKSPACE="beta")
        call("whoami")
        self.assertEqual((self.s.got[1]["path"], self.s.got[1]["headers"]["Authorization"]), ("/w/beta/v1/whoami", "Bearer other"))

    def key_clone(self, strict=False):
        """A clone set up the new way: url, workspace, the project key's file, the agent's name."""
        (self.d / "key").write_text("k-acme\n")
        extra = f'secret_file = "{self.d}/own/{{instance}}"\n' if strict else ""
        (self.d / ".flowee.toml").write_text(f'url = "{self.s.url}"\nworkspace = "acme"\nkey_file = "{self.d}/key"\nagent = "dev2"\n{extra}')
        flowee._config = None

    def test_the_project_key_acts_as_the_named_agent(self):
        self.key_clone()
        self.s.replies["/w/acme/v1/next"] = [(200, {"ok": True, "ticket": {"n": 4}})]
        rc, out, _ = call("next")
        self.assertEqual((rc, out), (0, '{"ticket": {"n": 4}}'))
        g = self.s.got[-1]
        self.assertEqual((g["headers"]["Authorization"], g["headers"]["X-Flowee-Agent"]), ("Bearer k-acme", "dev2"))
        os.environ["FLOWEE_AS"] = "tester"
        call("whoami")
        self.assertEqual(self.s.got[-1]["headers"]["X-Flowee-Agent"], "tester")
        self.s.replies["/w/acme/v1/next"] = [(403, {"ok": False, "error": "unknown_agent", "message": "There is no agent 'tester'; create it with `flowee.py agents add <role> tester`."})]
        rc, _, err = call("next")
        self.assertEqual((rc, err), (2, "refused: unknown_agent: There is no agent 'tester'; create it with `flowee.py agents add <role> tester`."))

    def test_roles_and_agents(self):
        self.key_clone()
        self.s.replies["/w/acme/v1/roles"] = [(200, {"ok": True, "roles": [
            {"name": "developer", "description": "Builds what a ready ticket asks for.", "commands": ["next", "handoff"], "claims": ["ready"], "several": True},
            {"name": "owner", "description": "Relays the owner's answers.", "commands": ["answer"], "claims": [], "several": False}]})]
        rc, out, _ = call("roles")
        self.assertEqual(rc, 0)
        self.assertEqual(out.splitlines(), ["developer (several): Builds what a ready ticket asks for.", "  claims: ready", "  commands: next, handoff",
                                            "owner (one): Relays the owner's answers.", "  claims: nothing (no queue)", "  commands: answer"])
        self.assertNotIn("X-Flowee-Agent", self.s.got[-1]["headers"])
        self.s.replies["/w/acme/v1/agents"] = [(200, {"ok": True, "secrets": "project", "agents": [
            {"name": "dev1", "role": "developer", "source": "api", "paused": False, "seen": "2026-11-23T10:00:00.000Z", "holds": [12]},
            {"name": "dev2", "role": "developer", "source": "api", "paused": True, "holds": []}]})]
        rc, out, _ = call("agents")
        self.assertEqual(out.splitlines(), ["dev1  developer  seen 2026-11-23T10:00:00.000Z  holds #12", "dev2  developer  paused, seen never  holds nothing"])
        self.s.replies["/w/acme/v1/agents"] = [(200, {"ok": True, "agent": {"name": "dev3", "role": "developer"}})]
        self.assertEqual(call("agents", "add", "developer")[:2], (0, '{"agent": {"name": "dev3", "role": "developer"}}'))
        self.assertEqual((self.s.got[-1]["method"], self.s.got[-1]["body"]), ("POST", {"role": "developer"}))
        call("agents", "rename", "dev3", "ada")
        self.assertEqual((self.s.got[-1]["method"], self.s.got[-1]["path"], self.s.got[-1]["body"]), ("PATCH", "/w/acme/v1/agents/dev3", {"name": "ada"}))
        call("agents", "pause", "ada")
        self.assertEqual(self.s.got[-1]["body"], {"paused": True})
        call("agents", "resume", "ada")
        self.assertEqual(self.s.got[-1]["body"], {"paused": False})
        call("agents", "remove", "ada")
        self.assertEqual((self.s.got[-1]["method"], self.s.got[-1]["path"]), ("DELETE", "/w/acme/v1/agents/ada"))

    def test_agents_add_is_idempotent_for_the_same_role(self):
        self.key_clone()
        taken = (409, {"ok": False, "error": "name_taken", "message": "The name 'dev1' is taken; choose another or leave the name out."})
        self.s.replies["/w/acme/v1/agents"] = [taken]
        self.s.replies["/w/acme/v1/agents/dev1"] = [(200, {"ok": True, "agent": {"name": "dev1", "role": "developer"}})]
        self.assertEqual(call("agents", "add", "developer", "dev1")[:2], (0, '{"agent": {"name": "dev1", "role": "developer"}, "existed": true}'))
        rc, _, err = call("agents", "add", "tester", "dev1")
        self.assertEqual((rc, err), (2, "refused: name_taken: The name 'dev1' is taken; choose another or leave the name out."))

    def test_strict_mode_stores_the_agents_own_secret_and_signs_in_with_it(self):
        self.key_clone(strict=True)
        self.s.replies["/w/acme/v1/agents"] = [(200, {"ok": True, "agent": {"name": "dev2", "role": "developer"}, "secret": "own-dev2"})]
        rc, out, _ = call("agents", "add", "developer", "dev2")
        f = self.d / "own" / "dev2"
        self.assertEqual((rc, json.loads(out)["secret_file"]), (0, str(f)))
        self.assertNotIn("own-dev2", out)
        self.assertEqual((f.read_text(), oct(f.stat().st_mode & 0o777)), ("own-dev2\n", "0o600"))
        call("whoami")
        self.assertEqual(self.s.got[-1]["headers"]["Authorization"], "Bearer own-dev2")
        self.s.replies["/w/acme/v1/agents"] = [(200, {"ok": True, "secrets": "per-agent", "agents": []})]
        call("agents")
        self.assertEqual(self.s.got[-1]["headers"]["Authorization"], "Bearer k-acme")

    def test_bodies_match_the_api(self):
        flowee.git = lambda *a, **k: "b" * 40
        flowee.last_gates = lambda: {"ok": True, "clean": True, "sha": "b" * 40}
        call("file", "A", "title", stdin="body text")
        call("spec", "3", "--title", "New", stdin="new body")
        call("pass", "3", "--owner-check", stdin="looks right")
        call("fail", "3", stdin="seen x")
        call("answer", "3", stdin="blue")
        call("escalate", "3", stdin="card")
        call("retest", "3", stdin="red gates came from #4")
        call("show", "3")
        call("show", "lib#3")
        call("file", "B", "--repo", "lib", stdin="b")
        self.assertEqual([(g["method"], g["path"], g["body"]) for g in self.s.got], [
            ("POST", "/w/acme/v1/file", {"title": "A title", "body": "body text"}),
            ("POST", "/w/acme/v1/spec", {"n": 3, "body": "new body", "title": "New"}),
            ("POST", "/w/acme/v1/pass", {"n": 3, "comment": "looks right", "build": "b" * 40, "gates": {"sha": "b" * 40, "ok": True}, "owner_check": True}),
            ("POST", "/w/acme/v1/fail", {"n": 3, "comment": "seen x", "build": "b" * 40}),
            ("POST", "/w/acme/v1/answer", {"n": 3, "text": "blue"}),
            ("POST", "/w/acme/v1/escalate", {"n": 3, "comment": "card"}),
            ("POST", "/w/acme/v1/retest", {"n": 3, "comment": "red gates came from #4"}),
            ("GET", "/w/acme/v1/show?n=3", None),
            ("GET", "/w/acme/v1/show?n=lib%233", None),
            ("POST", "/w/acme/v1/file", {"title": "B", "body": "b", "repo": "lib"}),
        ])

    def test_help_and_unknown_flags_never_reach_the_api(self):
        for c in ("whoami", "queue", "show", "next", "heartbeat", "release", "file", "handoff", "pass", "fail", "stuck",
                  "triage", "spec", "sendback", "rework", "retest", "escalate", "approve", "drop", "postpone", "resume",
                  "answer", "found", "unobtainable", "needsamples", "checked", "merge", "branch", "pr", "checks",
                  "roles", "agents", "gates", "commit", "push", "busy", "lock", "unlock", "version", "update", "sync"):
            for argv in ((c, "--help"), (c, "4", "-h"), (c, "4", "--help")):
                rc, out, _ = call(*argv)
                self.assertEqual((rc, out.splitlines()[0]), (0, flowee.__doc__.splitlines()[0]), argv)
        rc, _, err = call("approve", "30", "--force")
        self.assertEqual((rc, err), (2, "refused: unknown_flag: approve takes no --force; see `flowee.py --help`, and put a value starting with - after --"))
        self.assertEqual(call("pass", "3", "--samples")[0], 2)
        self.assertEqual(self.s.got, [])
        call("triage", "3", "--samples", "--", "-odd.bin", stdin="go")
        call("file", "--", "-1", "is", "odd", stdin="b")
        call("spec", "3", "--title", "-x", stdin="b")
        self.assertEqual([g["body"] for g in self.s.got], [{"n": 3, "comment": "go", "paths": ["-odd.bin"], "samples": True},
                                                          {"title": "-1 is odd", "body": "b"}, {"n": 3, "body": "b", "title": "-x"}])

    def test_pass_needs_green_gates_on_a_clean_head(self):
        flowee.git = lambda *a, **k: "b" * 40
        flowee.last_gates = lambda: {"ok": True, "clean": True, "sha": "a" * 40}
        rc, _, err = call("pass", "3", stdin="ok")
        self.assertEqual(rc, 2)
        self.assertIn("green gates", err)
        self.assertEqual(self.s.got, [])

    def test_retries_5xx_with_the_same_idempotency_key(self):
        self.s.replies["/w/acme/v1/approve"] = [(502, {"ok": False, "error": "github", "message": "x"}), (200, {"ok": True, "state": "closed"})]
        rc, out, _ = call("approve", "4")
        self.assertEqual((rc, json.loads(out)), (0, {"state": "closed"}))
        keys = {g["headers"]["Idempotency-Key"] for g in self.s.got}
        self.assertEqual((len(self.s.got), len(keys)), (2, 1))

    def test_exit_codes(self):
        self.s.replies["/w/acme/v1/next"] = [(200, {"ok": True, "ticket": None})]
        self.assertEqual(call("next"), (3, "none", ""))
        self.s.replies["/w/acme/v1/triage"] = [(403, {"ok": False, "error": "wrong_role", "message": "Only the board may use triage."})]
        rc, _, err = call("triage", "1", stdin="go")
        self.assertEqual((rc, err), (2, "refused: wrong_role: Only the board may use triage."))
        self.s.replies["/w/acme/v1/whoami"] = [(401, {"ok": False, "error": "unauthorized", "message": "Unknown or missing token."})]
        self.assertEqual(call("whoami")[0], 1)
        self.assertEqual(call("frobnicate")[0], 2)

    def test_exit_codes_from_a_real_process(self):
        env = dict(os.environ, FLOWEE_AS="dev1")
        run = lambda *a: subprocess.run([sys.executable, str(HERE / "flowee.py"), *a], env=env, capture_output=True, text=True, stdin=subprocess.DEVNULL)
        self.s.replies["/w/acme/v1/next"] = [(200, {"ok": True, "ticket": None})]
        self.assertEqual(run("next").returncode, 3)
        with socket.socket() as s:  # a port nobody listens on
            s.bind(("127.0.0.1", 0))
            env["FLOWEE_URL"] = f"http://127.0.0.1:{s.getsockname()[1]}"
        self.assertEqual(run("whoami").returncode, 1)
        env.pop("FLOWEE_URL")
        env["FLOWEE_CONFIG"] = str(self.d / "missing.toml")
        r = run("whoami")
        self.assertEqual((r.returncode, r.stderr.strip()), (2, "refused: set FLOWEE_URL or `url` in .flowee.toml"))


class SelfCheck(Remote):
    """`version` and `update` against the instance's GET /version and /client/flowee.py, on a copy of the client."""

    def copy(self):
        me = self.d / "flowee.py"
        shutil.copy(HERE / "flowee.py", me)
        return me

    def served(self, version, data):
        import hashlib
        self.s.replies["/version"] = [(200, {"ok": True, "flowee": "9.9.9", "commit": "abc123def456",
                                             "client": {"version": version, "sha256": hashlib.sha256(data).hexdigest()}})]
        self.s.replies["/client/flowee.py"] = [(200, data)]

    def test_version_says_up_to_date_newer_or_differs(self):
        me = self.copy()
        self.served(flowee.VERSION, me.read_bytes())
        rc, out, _ = call("version")
        lines = out.splitlines()
        self.assertEqual(rc, 0)
        self.assertRegex(lines[0], rf"^client {re.escape(flowee.VERSION)} \([0-9a-f]{{12}}\)$")
        self.assertEqual(lines[1:], [f"server 9.9.9 (commit abc123def456), serving client {flowee.VERSION} ({lines[0][-13:-1]})", "up to date"])
        self.assertNotIn("Authorization", self.s.got[-1]["headers"])
        self.assertEqual(self.s.got[-1]["path"], "/version")
        self.served("99.0.0", b"VERSION = \"99.0.0\"\n")
        self.assertIn("the instance serves a newer client: update with `python3 ", call("version")[1])
        self.served(flowee.VERSION, b"VERSION = \"0.0.1\"\n")
        self.assertIn("this file differs from the served client", call("version")[1])
        self.s.replies["/version"] = [(404, {"ok": False})]
        self.assertEqual(call("version")[0], 1)

    def test_update_replaces_the_file_only_with_a_client_that_parses(self):
        me = self.copy()
        run = lambda: subprocess.run([sys.executable, str(me), "update"], env=dict(os.environ), capture_output=True, text=True)
        before = me.read_bytes()
        self.served("99.0.0", b"def broken(:\n")
        r = run()
        self.assertEqual(r.returncode, 2)
        self.assertIn("refused: the served client does not parse", r.stderr)
        self.assertEqual(me.read_bytes(), before)
        new = before.replace(f'VERSION = "{flowee.VERSION}"'.encode(), b'VERSION = "99.0.0"')
        self.served("99.0.0", new)
        r = run()
        self.assertEqual((r.returncode, r.stdout.strip()), (0, f"updated {me}: {flowee.VERSION} -> 99.0.0"))
        self.assertEqual(me.read_bytes(), new)
        self.assertEqual(oct(me.stat().st_mode & 0o777), oct((HERE / "flowee.py").stat().st_mode & 0o777))
        self.assertEqual([p.name for p in self.d.glob(".flowee-*")], [])
        self.assertIn("is already the served client 99.0.0", run().stdout)


FAKE_HERMES = r'''
import json, os, sys, time
from pathlib import Path
here = Path(__file__).parent
with open(here / "argv.jsonl", "a") as f:
    f.write(json.dumps(sys.argv[1:]) + "\n")
if (here / "fail").exists():
    sys.exit(1)
a = sys.argv[2:]
if a[0] == "--board":
    a = a[2:]
db = here / "cards.json"
cards = json.loads(db.read_text()) if db.exists() else []
opt = lambda k: a[a.index(k) + 1] if k in a else None
if a[0] == "list":
    print(json.dumps([c for c in cards if c["tenant"] == opt("--tenant") and c["status"] != "archived"]))
elif a[0] == "create":
    same = [c for c in cards if c["key"] == opt("--idempotency-key") and c["status"] != "archived"]
    if same:
        print(json.dumps(same[0]))
        sys.exit(0)
    c = {"id": f"t{len(cards) + 1}", "title": a[1], "assignee": opt("--assignee"), "status": "ready", "tenant": opt("--tenant"),
         "workspace_path": opt("--workspace").split(":", 1)[1], "key": opt("--idempotency-key"), "body": opt("--body"),
         "created_at": int(time.time()), "completed_at": None}
    cards.append(c)
    db.write_text(json.dumps(cards))
    print(json.dumps(c))
'''


class Waker(Remote):
    """The hermes-kanban waker against a fake `hermes` that records its argv and dedups on the idempotency key."""

    def setUp(self):
        super().setUp()
        self.h = self.d / "hermes"
        self.h.mkdir()
        (self.h / "fake.py").write_text(FAKE_HERMES)
        (self.d / "key").write_text("k-acme\n")
        self.agents = [{"name": "board", "role": "board", "paused": False, "holds": []},
                       {"name": "dev1", "role": "developer", "paused": False, "holds": []},
                       {"name": "dev2", "role": "developer", "paused": False, "holds": []},
                       {"name": "tester", "role": "tester", "paused": False, "holds": []}]
        self.ready([])

    def conf(self, waker=True, extra="", agents=("dev1", "dev2", "tester")):
        rows = "".join(f'{a} = {{ profile = "acme", dir = "{self.d}/clones/{a}" }}\n' for a in agents)
        w = (f'[waker]\nkind = "hermes-kanban"\ncommand = ["{sys.executable}", "{self.h}/fake.py"]\n{extra}\n[waker.agents]\n{rows}'
             if waker else "")
        (self.d / ".flowee.toml").write_text(f'url = "{self.s.url}"\nworkspace = "acme"\nkey_file = "{self.d}/key"\nagent = "dev1"\n{w}')
        flowee._config = None

    def ready(self, entries, status=200):
        body = {"ok": True, "ready": entries, "held": [], "agents": self.agents, "source": "mirror"} if status == 200 else {"ok": False, "error": "not_found", "message": "There is no GET /v1/ready."}
        self.s.replies["/w/acme/v1/ready"] = [(status, body)]

    def argv(self):
        f = self.h / "argv.jsonl"
        return [json.loads(x)[1:] for x in f.read_text().splitlines()] if f.exists() else []

    def creates(self):
        return [a for a in self.argv() if "create" in a]

    def cards(self):
        f = self.h / "cards.json"
        return json.loads(f.read_text()) if f.exists() else []

    def set_card(self, cid, **kw):
        cards = self.cards()
        for c in cards:
            if c["id"] == cid:
                c.update(kw)
        (self.h / "cards.json").write_text(json.dumps(cards))

    def handoff(self, wake):
        self.s.replies["/w/acme/v1/handoff"] = [(200, {"ok": True, "state": "ready for testing", "wake": wake})]
        return call("handoff", "12", stdin="done")

    W12 = [{"role": "tester", "n": 12, "key": "flowee:acme:12:3"}]

    def test_without_waker_nothing_is_called_and_stdout_is_unchanged(self):
        self.conf(waker=False)
        real = flowee.subprocess.run
        flowee.subprocess.run = lambda a, *r, **k: real(a, *r, **k) if a[0] == "git" else self.fail(f"subprocess {a}")
        try:
            rc, out, err = self.handoff(self.W12)
        finally:
            flowee.subprocess.run = real
        self.assertEqual((rc, json.loads(out), err), (0, {"state": "ready for testing", "wake": self.W12}, ""))
        self.assertEqual([g["path"] for g in self.s.got], ["/w/acme/v1/handoff"])

    def test_unknown_kind_is_refused_before_the_command(self):
        (self.d / ".flowee.toml").write_text(f'url = "{self.s.url}"\nworkspace = "acme"\nkey_file = "{self.d}/key"\nagent = "dev1"\n[waker]\nkind = "pager"\n')
        flowee._config = None
        rc, _, err = self.handoff(self.W12)
        self.assertEqual((rc, err), (2, "refused: unknown waker kind 'pager' in [waker]; known: hermes-kanban"))
        self.assertEqual(self.s.got, [])

    def test_a_wake_makes_one_card_with_the_flags(self):
        self.conf(extra='board = "flowee"\nmax_runtime = "3h"\nskills = ["flowee-use"]')
        rc, out, err = self.handoff(self.W12)
        self.assertEqual((rc, json.loads(out)["state"], err), (0, "ready for testing", ""))
        [a] = self.creates()
        self.assertEqual(a[:4], ["--board", "flowee", "create", "Flowee acme #12: tester"])
        for flag, v in (("--assignee", "acme"), ("--workspace", f"dir:{os.path.realpath(self.d / 'clones/tester')}"), ("--tenant", "flowee-acme"),
                        ("--idempotency-key", "flowee:acme:12:3"), ("--max-runtime", "3h"), ("--skill", "flowee-use"), ("--body", flowee.BODY)):
            self.assertEqual(a[a.index(flag) + 1], v, flag)
        self.assertEqual(a[-1], "--json")
        self.assertIn("(once)", flowee.BODY)  # a woken board run takes one ticket per card

    def test_the_same_wake_twice_then_sync_holds_one_card(self):
        self.conf()
        self.handoff(self.W12)
        self.set_card("t1", status="done", completed_at=int(time.time()))  # open cards are skipped by title, done ones by key
        self.handoff(self.W12)
        self.ready([{"n": 12, "role": "tester", "state": "ready for testing", "key": "flowee:acme:12:3", "since": "x"}])
        self.assertEqual(json.loads(call("sync")[1]), {"created": [], "existing": 1, "rewoken": [], "gave_up": []})
        self.assertEqual({a[a.index("--idempotency-key") + 1] for a in self.creates()}, {"flowee:acme:12:3"})
        self.assertEqual((len(self.creates()), len(self.cards())), (3, 1))

    def test_a_failing_hermes_never_changes_the_command(self):
        self.conf()
        (self.h / "fail").write_text("")
        rc, out, err = self.handoff(self.W12)
        self.assertEqual((rc, json.loads(out)), (0, {"state": "ready for testing", "wake": self.W12}))
        self.assertEqual(len(err.splitlines()), 1)
        self.assertTrue(err.startswith("waker: "), err)

    def test_targets_a_free_agent_of_the_role(self):
        self.conf()
        self.agents[1]["holds"] = [7]
        dev = [{"role": "developer", "n": 5, "key": "flowee:acme:5:1"}]
        self.handoff(dev)
        self.assertEqual(self.cards()[-1]["workspace_path"], os.path.realpath(self.d / "clones/dev2"))
        self.agents[2]["paused"] = True
        self.ready([])
        self.handoff([{"role": "developer", "n": 6, "key": "flowee:acme:6:1"}])
        self.assertEqual(self.cards()[-1]["workspace_path"], os.path.realpath(self.d / "clones/dev1"))
        self.agents[2]["paused"] = False
        self.ready([])
        rc, _, _ = self.handoff([{"role": "developer", "n": 8, "key": "flowee:acme:8:1"}])
        self.assertEqual((rc, len(self.cards())), (0, 2))  # both have an open card: none now
        self.set_card("t1", status="done", completed_at=int(time.time()))
        self.ready([{"n": 8, "role": "developer", "state": "ready", "key": "flowee:acme:8:1", "since": "x"}])
        out = json.loads(call("sync")[1])
        self.assertEqual([(c["n"], c["agent"]) for c in out["created"]], [(8, "dev2")])
        self.conf(agents=("dev1",))
        rc, _, err = self.handoff([{"role": "board", "n": 9, "key": "flowee:acme:9:1"}])
        self.assertEqual((rc, err, len(self.cards())), (0, "", 3))  # no board agent configured

    def test_sync_creates_missing_cards_and_rewakes(self):
        self.conf(extra="rewake_minutes = 30\nmax_rewakes = 2", agents=("board", "dev1", "dev2", "tester"))
        entries = [{"n": 1, "role": "board", "state": "needs triage", "key": "flowee:acme:1:1", "since": "x"},
                   {"n": 2, "role": "developer", "state": "ready", "key": "flowee:acme:2:4", "since": "x"},
                   {"n": 3, "role": "tester", "state": "ready for testing", "key": "flowee:acme:3:2", "since": "x"}]
        self.handoff([{"role": "board", "n": 1, "key": "flowee:acme:1:1"}])
        self.ready(entries)
        out = json.loads(call("sync")[1])
        self.assertEqual(([c["n"] for c in out["created"]], out["existing"]), ([2, 3], 1))
        self.assertEqual(json.loads(call("sync")[1]), {"created": [], "existing": 3, "rewoken": [], "gave_up": []})
        old = int(time.time()) - 3600
        self.ready(entries[:1])
        self.set_card("t1", status="done", completed_at=old)
        self.assertEqual(json.loads(call("sync")[1])["rewoken"][0]["key"], "flowee:acme:1:1:r1")
        self.set_card("t4", status="done", completed_at=old)
        self.assertEqual(json.loads(call("sync")[1])["rewoken"][0]["key"], "flowee:acme:1:1:r2")
        self.set_card("t5", status="done", completed_at=int(time.time()))
        self.assertEqual(json.loads(call("sync")[1])["existing"], 1)  # done too recently
        self.set_card("t5", completed_at=old)
        rc, out, err = call("sync")
        self.assertEqual((rc, json.loads(out)["gave_up"], err), (0, [{"n": 1, "role": "board", "wakes": 3}], "waker: #1 not taken after 3 wakes"))
        self.assertEqual(len(self.cards()), 5)

    def test_sync_refusals_dry_run_and_no_agent_identity(self):
        self.conf(waker=False)
        entries = [{"n": 4, "role": "developer", "state": "ready", "key": "flowee:acme:4:1", "since": "x"}]
        self.ready(entries)
        rc, out, _ = call("sync", "--dry-run")
        self.assertEqual((rc, json.loads(out)["created"]), (0, [{"n": 4, "role": "developer", "key": "flowee:acme:4:1", "agent": None}]))
        self.assertEqual(call("sync")[0], 2)
        self.conf()
        rc, out, _ = call("sync", "--dry-run")
        self.assertEqual((rc, json.loads(out)["created"][0]["agent"], self.creates()), (0, "dev1", []))
        self.ready([], status=404)
        rc, _, err = call("sync")
        self.assertEqual((rc, err), (2, "refused: the instance predates GET /v1/ready: update it, or keep the agents polling"))
        os.environ["FLOWEE_CONFIG"] = str(self.d / "noagent.toml")
        Path(os.environ["FLOWEE_CONFIG"]).write_text((self.d / ".flowee.toml").read_text().replace('agent = "dev1"\n', ""))
        flowee._config = None
        self.ready(entries)
        self.assertEqual(call("sync")[0], 0)
        g = self.s.got[-1]
        self.assertEqual((g["path"], g["headers"]["Authorization"], "X-Flowee-Agent" in g["headers"]), ("/w/acme/v1/ready", "Bearer k-acme", False))


class Local(unittest.TestCase):
    def setUp(self):
        self.d = Path(tempfile.mkdtemp(prefix="flowee-local-"))
        flowee._config = {}

    def tearDown(self):
        flowee._config = None
        shutil.rmtree(self.d, ignore_errors=True)

    def test_message_rules(self):
        self.assertEqual(flowee.check_message(7, "fix(web): x"), "fix(web): x (#7)")
        self.assertEqual(flowee.check_message(7, "fix(web): x (#7)"), "fix(web): x (#7)")
        for bad in ("fix(web): x (#8)", "fixed stuff", "fix(web): a\nb", "feat:x", "wip(web): x"):
            with self.assertRaises(flowee.Refused):
                flowee.check_message(7, bad)
        flowee._config = {"commit_types": ["wip"], "ticket_suffix": " [GH-{n}]"}
        self.assertEqual(flowee.check_message(7, "wip(web): x"), "wip(web): x [GH-7]")
        with self.assertRaises(flowee.Refused):
            flowee.check_message(7, "wip: x [GH-8]")

    def test_subject_max_counts_the_final_message(self):
        flowee._config = {}
        self.assertEqual(len(flowee.check_message(7, "fix(web): " + "x" * 200)), 215)
        flowee._config = {"subject_max": 72}
        at = "fix(web): " + "x" * 57  # 67 + " (#7)" = 72
        for msg in (at, at + " (#7)", at[:-1] + "ü"):
            self.assertEqual(len(flowee.check_message(7, msg)), 72)
        for msg in (at + "x", at + "x (#7)"):
            with self.assertRaises(flowee.Refused) as r:
                flowee.check_message(7, msg)
            self.assertEqual(str(r.exception), "the message is 73 characters with its ticket suffix, the limit is 72: shorten it")

    def test_alias_tickets_of_several_repositories(self):
        flowee._config = {}
        self.assertEqual([flowee.ref(x) for x in ("7", "#7", "app#7")], [7, 7, "app#7"])
        with self.assertRaises(ValueError):
            flowee.ref("App#7")
        self.assertEqual(flowee.check_message("app#7", "fix(web): x"), "fix(web): x (app#7)")
        self.assertEqual(flowee.check_message("app#7", "fix(web): x (#7)"), "fix(web): x (#7)")
        self.assertEqual(flowee.check_message("app#7", "fix(web): x (app#7)"), "fix(web): x (app#7)")
        for bad in ("fix(web): x (lib#7)", "fix(web): x (#8)"):
            with self.assertRaises(flowee.Refused):
                flowee.check_message("app#7", bad)
        with self.assertRaises(flowee.Refused):
            flowee.check_message(7, "fix(web): x (app#7)")

    def test_gates_stop_at_the_first_failure_with_one_log_each(self):
        steps = [("one", ".", ["true"]), ("two", ".", ["sh", "-c", "echo boom; exit 3"]), ("three", ".", ["true"])]
        with contextlib.redirect_stdout(io.StringIO()):
            ok, failed = flowee.run_gates(steps, self.d / "logs")
        self.assertEqual((ok, failed), (False, "two"))
        self.assertEqual(sorted(p.name for p in (self.d / "logs").iterdir()), ["one.log", "two.log"])
        self.assertIn("boom", (self.d / "logs/two.log").read_text())


class Locks(unittest.TestCase):
    """lock / unlock: scratch lock directories only, no url, key or network."""

    def setUp(self):
        self.d = Path(tempfile.mkdtemp(prefix="flowee-locks-"))
        self.locks = self.d / "locks"
        self.env = dict(os.environ)
        for k in [k for k in os.environ if k.startswith("FLOWEE_")]:
            del os.environ[k]
        flowee._config = {"lock_dir": str(self.locks)}

    def tearDown(self):
        os.environ.clear()
        os.environ.update(self.env)
        flowee._config = None
        shutil.rmtree(self.d, ignore_errors=True)

    def as_(self, who, *argv):
        os.environ["FLOWEE_AS"] = who
        return call(*argv)

    def age(self, name, minutes):
        t = time.time() - minutes * 60
        os.utime(self.locks / name, (t, t))

    def test_one_holder_until_it_unlocks(self):
        self.assertEqual(self.as_("a", "lock", "vm"), (0, "locked vm", ""))
        self.assertEqual((self.locks / "vm").read_text(), "a\n")
        self.age("vm", 7)
        self.assertEqual(self.as_("b", "lock", "vm"), (2, "", "refused: vm is held by a for 7 min"))
        self.assertEqual(self.as_("b", "unlock", "vm"), (2, "", "refused: vm is held by a for 7 min"))
        self.assertEqual((self.locks / "vm").read_text(), "a\n")
        self.assertEqual(self.as_("a", "lock", "vm"), (0, "locked vm", ""))  # the holder again: the age restarts
        self.assertLess(time.time() - (self.locks / "vm").stat().st_mtime, 60)
        self.assertEqual(self.as_("a", "unlock", "vm"), (0, "unlocked vm", ""))
        self.assertEqual(self.as_("b", "unlock", "vm"), (0, "vm was free", ""))
        self.assertEqual(self.as_("b", "lock", "vm"), (0, "locked vm", ""))
        self.assertEqual((self.locks / "vm").read_text(), "b\n")

    def test_an_old_lock_is_taken_over(self):
        self.as_("a", "lock", "vm")
        self.age("vm", 119)
        self.assertEqual(self.as_("b", "lock", "vm")[0], 2)  # busy_hours' default, 2 h
        self.age("vm", 121)
        self.assertEqual(self.as_("b", "unlock", "vm")[0], 2)
        self.assertEqual(self.as_("b", "lock", "vm"), (0, "locked vm (taken over from a after 121 min)", ""))
        self.assertEqual((self.locks / "vm").read_text(), "b\n")
        flowee._config |= {"busy_hours": 1}
        self.age("vm", 61)
        self.assertEqual(self.as_("a", "lock", "vm")[0], 0)
        flowee._config |= {"lock_hours": 3}
        self.age("vm", 121)
        self.assertEqual(self.as_("b", "lock", "vm")[0], 2)
        self.age("vm", 181)
        self.assertEqual(self.as_("b", "lock", "vm")[0], 0)

    def test_bad_names_and_no_agent_write_nothing(self):
        for c in ("lock", "unlock"):
            for bad in ("Vm", "../x", "a/b", "", "a--b", "-a", "a-", ".guard", "a b"):
                rc, out, err = self.as_("a", c, "--", bad)
                self.assertEqual((rc, out), (2, ""), bad)
                self.assertIn("is no lock name", err)
            self.assertEqual(self.as_("a", c)[0], 2)
            del os.environ["FLOWEE_AS"]
            rc, _, err = call(c, "vm")
            self.assertEqual((rc, err), (2, "refused: set FLOWEE_AS or `agent` in .flowee.toml (e.g. board, dev1, tester or owner)"))
        self.assertFalse(self.locks.exists())

    def test_concurrent_callers_one_wins(self):
        cfg = self.d / "flowee.toml"
        cfg.write_text(f'lock_dir = "{self.locks}"\n')
        env = dict(os.environ, FLOWEE_CONFIG=str(cfg))

        def race():
            ps = [subprocess.Popen([sys.executable, str(HERE / "flowee.py"), "lock", "vm"], env=dict(env, FLOWEE_AS=f"dev{i}"),
                                   stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True) for i in range(8)]
            done = [(*p.communicate(), p.returncode) for p in ps]
            won = [i for i, r in enumerate(done) if r[2] == 0]
            self.assertEqual(sorted(r[2] for r in done), [0] + [2] * 7, done)
            self.assertEqual((self.locks / "vm").read_text(), f"dev{won[0]}\n")
            for _, err, rc in done:
                if rc:
                    self.assertEqual(err.strip(), f"refused: vm is held by dev{won[0]} for 0 min")

        race()  # a free name
        (self.locks / "vm").write_text("gone\n")
        self.age("vm", 500)
        race()  # an expired lock

    def test_two_clones_share_the_lock_dir_of_their_config(self):
        run = lambda who, *a: subprocess.run([sys.executable, str(HERE / "flowee.py"), *a], cwd=self.d / who, capture_output=True, text=True)
        for who in ("a", "b"):
            (self.d / who).mkdir()
            subprocess.run(["git", "init", "-q"], cwd=self.d / who, check=True)
            (self.d / who / ".flowee.toml").write_text(f'agent = "{who}"\nlock_dir = "{self.locks}"\n')
        self.assertEqual(run("a", "lock", "vm").returncode, 0)
        r = run("b", "lock", "vm")
        self.assertEqual((r.returncode, r.stderr.strip()), (2, "refused: vm is held by a for 0 min"))
        self.assertEqual(run("a", "unlock", "vm").returncode, 0)
        self.assertEqual(run("b", "lock", "vm").returncode, 0)
        self.assertEqual(sorted(p.name for p in self.locks.iterdir()), [".guard", "vm"])


@unittest.skipUnless(shutil.which("gpg"), "gpg missing")
class FeatureCommands(Remote):
    """Samples, untrusted text and pull request commands send what the API expects."""

    def test_feature_bodies(self):
        call("found", "4", "Samples/a.qoi", "Samples/b.qoi", stdin="got them")
        call("triage", "4", "--samples", stdin="needs one")
        call("triage", "4", "Samples/a.qoi", stdin="ready")
        call("unobtainable", "4", stdin="### For the owner")
        call("checked", "4", stdin="nothing new")
        call("merge", "4")
        self.assertEqual([(g["path"], g["body"]) for g in self.s.got], [
            ("/w/acme/v1/found", {"n": 4, "comment": "got them", "paths": ["Samples/a.qoi", "Samples/b.qoi"]}),
            ("/w/acme/v1/triage", {"n": 4, "comment": "needs one", "paths": [], "samples": True}),
            ("/w/acme/v1/triage", {"n": 4, "comment": "ready", "paths": ["Samples/a.qoi"], "samples": False}),
            ("/w/acme/v1/unobtainable", {"n": 4, "comment": "### For the owner"}),
            ("/w/acme/v1/checked", {"n": 4, "comment": "nothing new"}),
            ("/w/acme/v1/merge", {"n": 4}),
        ])

    def test_checks_exit_codes_wait_on_pending(self):
        for pull, rc, text in (({"state": "open", "checks": "green"}, 0, "green"), ({"state": "open", "checks": "pending", "waiting": "build (in progress)"}, 3, "pending: build (in progress)"),
                               ({"state": "open", "checks": "failed"}, 2, "failed"), ({"state": "merged"}, 0, "merged")):
            self.s.replies["/w/acme/v1/show"] = [(200, {"ok": True, "pull": pull})]
            self.assertEqual(call("checks", "4")[:2], (rc, text))
        self.s.replies["/w/acme/v1/show"] = [(200, {"ok": True, "pull": None})]
        self.assertEqual(call("checks", "4")[0], 2)

    def test_branch_commands_need_a_flow_with_pull_requests(self):
        self.s.replies["/w/acme/v1/show"] = [(200, {"ok": True, "state": "in development"})]
        rc, _, err = call("branch", "4")
        self.assertEqual((rc, err), (2, "refused: this workspace's flow has no pull requests: work on the main branch"))


class GitSteps(unittest.TestCase):
    """commit, push with a rejected-push retry, gates, busy: real git and a throwaway gpg key, in scratch repos."""

    def setUp(self):
        self.d = Path(tempfile.mkdtemp(prefix="flowee-git-"))
        self.cwd, self.env = os.getcwd(), dict(os.environ)
        gh = self.d / "gnupg"
        gh.mkdir(mode=0o700)
        os.environ.update(GNUPGHOME=str(gh), GIT_CONFIG_GLOBAL=str(self.d / "gitconfig"), GIT_CONFIG_NOSYSTEM="1")
        for k in ("GPG_STAGE_DIR", "FLOWEE_CONFIG"):
            os.environ.pop(k, None)
        subprocess.run(["gpg", "--batch", "--passphrase", "", "--quick-gen-key", "T <t@example.org>", "ed25519", "sign", "never"],
                       check=True, capture_output=True)
        for k, v in (("user.name", "T"), ("user.email", "t@example.org"), ("user.signingkey", "t@example.org"), ("init.defaultBranch", "main")):
            subprocess.run(["git", "config", "--global", k, v], check=True)
        g = lambda *a, cwd=None: subprocess.run(["git", *a], cwd=cwd, check=True, capture_output=True, text=True).stdout
        self.g = g
        g("init", "-q", "--bare", str(self.d / "origin.git"))
        g("clone", "-q", str(self.d / "origin.git"), str(self.d / "a"))
        # the client pushes to `origin`: before anything else runs, it must be this scratch bare repo
        assert g("remote", "get-url", "origin", cwd=self.d / "a").strip() == str(self.d / "origin.git")
        (self.d / "a/f").write_text("1\n")
        (self.d / "a/.flowee.toml").write_text('main_branch = "main"\n[[gates]]\nname = "one"\ncmd = ["true"]\n')
        g("add", "f", ".flowee.toml", cwd=self.d / "a")
        g("commit", "-q", "-S", "-m", "chore(x): start (#1)", cwd=self.d / "a")
        g("push", "-q", "origin", "HEAD:main", cwd=self.d / "a")
        g("clone", "-q", str(self.d / "origin.git"), str(self.d / "b"))
        for c in ("a", "b"):
            url = g("remote", "get-url", "origin", cwd=self.d / c).strip()
            assert url == str(self.d / "origin.git"), url
        self.real_git = flowee.git
        flowee._config = None

    def tearDown(self):
        os.chdir(self.cwd)
        os.environ.clear()
        os.environ.update(self.env)
        flowee.git = self.real_git
        flowee._config = None
        shutil.rmtree(self.d, ignore_errors=True)

    def green(self):
        flowee.gates_file().write_text(json.dumps({"ok": True, "tree": flowee.tree_id()}))

    def test_commit_needs_green_gates_on_this_tree_then_signs(self):
        os.chdir(self.d / "a")
        (self.d / "a/f").write_text("2\n")
        with self.assertRaises(flowee.Refused):
            flowee.cmd_commit(5, "fix(x): two", ["f"])
        self.green()
        (self.d / "a/g").write_text("changed after the gates\n")
        with self.assertRaises(flowee.Refused):
            flowee.cmd_commit(5, "fix(x): two", ["f"])
        os.remove(self.d / "a/g")
        with contextlib.redirect_stdout(io.StringIO()):
            flowee.cmd_commit(5, "fix(x): two", ["f"])
        self.assertEqual(self.g("log", "-1", "--format=%s", cwd=self.d / "a").strip(), "fix(x): two (#5)")
        self.assertNotEqual(self.g("log", "-1", "--format=%G?", cwd=self.d / "a").strip(), "N")

    def test_push_rebases_and_retries_a_rejected_push(self):
        os.chdir(self.d / "b")
        (self.d / "b/h").write_text("b\n")
        self.green()
        with contextlib.redirect_stdout(io.StringIO()):
            flowee.cmd_commit(6, "feat(x): from b", ["h"])
        real, pushed = flowee.git, []

        def git(*a, **k):
            out = real(*a, **k)
            if "fetch" in a and not pushed:  # another agent pushes between our fetch and our push
                pushed.append(1)
                (self.d / "a/f").write_text("from a\n")
                self.g("commit", "-q", "-S", "-am", "fix(x): from a (#2)", cwd=self.d / "a")
                self.g("push", "-q", "origin", "HEAD:main", cwd=self.d / "a")
            return out

        flowee.git = git
        err = io.StringIO()
        with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(err):
            self.assertEqual(flowee.cmd_push(), 0)
        self.assertIn("push rejected", err.getvalue())
        log = self.g("log", "--format=%G? %s", "main", cwd=self.d / "origin.git").splitlines()
        self.assertEqual([x[2:] for x in log], ["feat(x): from b (#6)", "fix(x): from a (#2)", "chore(x): start (#1)"])
        self.assertTrue(all(x[0] != "N" for x in log), log)

    def test_branch_pr_and_push_stay_on_the_ticket_branch(self):
        s = Server()
        try:
            os.chdir(self.d / "a")
            (self.d / "a/.flowee.toml").write_text(f'url = "{s.url}"\ninstance = "dev1"\nmain_branch = "main"\n[[gates]]\nname = "one"\ncmd = ["true"]\n')
            os.environ["FLOWEE_TOKEN"] = "t"
            flowee._config = None
            s.replies["/v1/show"] = [(200, {"ok": True, "branch": "flowee/5"})]
            s.replies["/v1/pr"] = [(200, {"ok": True, "pull": {"number": 9, "url": "u", "branch": "flowee/5"}})]
            self.assertEqual(call("branch", "5")[:2], (0, "flowee/5"))
            self.assertEqual(self.g("rev-parse", "--abbrev-ref", "HEAD", cwd=self.d / "a").strip(), "flowee/5")
            rc, _, err = call("pr", "5")
            self.assertEqual(rc, 2)
            self.assertIn("refused: no commit on flowee/5 beyond main: commit first", err)
            (self.d / "a/f").write_text("5\n")
            self.green()
            with contextlib.redirect_stdout(io.StringIO()):
                flowee.cmd_commit(5, "fix(x): five", ["f"])
            rc, out, _ = call("pr", "5")
            self.assertEqual((rc, json.loads(out)), (0, {"pull": {"number": 9, "url": "u", "branch": "flowee/5"}}))
            self.assertEqual(s.got[-1]["body"], {"n": 5})
            heads = self.g("ls-remote", "--heads", "origin", cwd=self.d / "a")
            self.assertIn("refs/heads/flowee/5", heads)
            main = self.g("rev-parse", "origin/main", cwd=self.d / "a").strip()
            self.assertEqual(self.g("ls-remote", "origin", "refs/heads/main", cwd=self.d / "a").split()[0], main)  # main untouched
            (self.d / "a/f").write_text("6\n")
            self.green()
            with contextlib.redirect_stdout(io.StringIO()):
                flowee.cmd_commit(5, "fix(x): six", ["f"])
                self.assertEqual(flowee.cmd_push(), 0)
            self.assertIn(self.g("rev-parse", "HEAD", cwd=self.d / "a").strip(), self.g("ls-remote", "origin", "refs/heads/flowee/5", cwd=self.d / "a"))
            self.g("switch", "-q", "main", cwd=self.d / "a")
            self.assertEqual(call("branch", "5")[:2], (0, "flowee/5"))  # the existing local branch again
        finally:
            s.srv.shutdown()
            s.srv.server_close()

    def serve(self):
        """A stand-in API and a configuration outside the clone, so the working tree stays clean for the rebase."""
        s = Server()
        self.addCleanup(s.srv.server_close)
        self.addCleanup(s.srv.shutdown)
        (self.d / "conf.toml").write_text(f'url = "{s.url}"\ninstance = "dev1"\nmain_branch = "main"\n[[gates]]\nname = "one"\ncmd = ["true"]\n')
        os.environ.update(FLOWEE_CONFIG=str(self.d / "conf.toml"), FLOWEE_TOKEN="t")
        flowee._config = None
        return s

    def test_push_reports_the_pushed_commits_and_a_failed_report_keeps_exit_0(self):
        s = self.serve()
        os.chdir(self.d / "b")
        before = self.g("rev-parse", "HEAD").strip()
        for k in (1, 2):
            (self.d / "b/h").write_text(f"{k}\n")
            self.green()
            with contextlib.redirect_stdout(io.StringIO()):
                flowee.cmd_commit(6, f"feat(x): step {k}", ["h"])
        shas = self.g("log", "--reverse", "--format=%H", f"{before}..HEAD").split()
        rc, _, err = call("push")
        self.assertEqual((rc, err), (0, ""))
        self.assertEqual([(g["method"], g["path"], g["body"]) for g in s.got], [("POST", "/v1/pushed", {
            "origin": str(self.d / "origin.git"), "before": before,
            "commits": [{"sha": shas[0], "subject": "feat(x): step 1 (#6)"}, {"sha": shas[1], "subject": "feat(x): step 2 (#6)"}]})])
        s.replies["/v1/pushed"] = [(400, {"ok": False, "error": "bad_request", "message": "No."})]
        for k in (3, 4):
            if k == 4:
                os.environ.pop("FLOWEE_CONFIG")
                flowee._config = None
            (self.d / "b/h").write_text(f"{k}\n")
            self.green()
            with contextlib.redirect_stdout(io.StringIO()):
                flowee.cmd_commit(6, f"feat(x): step {k}", ["h"])
            rc, out, err = call("push")
            self.assertEqual((rc, out.startswith("pushed 1 commit(s)")), (0, True))
            self.assertEqual(err, "report skipped: bad_request: No." if k == 3 else "report skipped: set FLOWEE_URL or `url` in .flowee.toml")
        self.assertEqual(self.g("ls-remote", "origin", "refs/heads/main").split()[0], self.g("rev-parse", "HEAD").strip())

    def test_handoff_carries_the_tickets_commits_on_main(self):
        s = self.serve()
        os.chdir(self.d / "a")
        start = self.g("rev-parse", "HEAD").strip()
        for msg in ("fix(x): five (#5)", "fix(x): other (#25)", "fix(x): five again (#5)"):
            (self.d / "a/f").write_text(msg)
            self.g("commit", "-q", "-S", "-am", msg)
        self.g("push", "-q", "origin", "HEAD:main")
        on_main = [dict(zip(("sha", "subject"), x.split("\t"))) for x in self.g("log", "--reverse", "--format=%H%x09%s", f"{start}..HEAD").splitlines()]
        (self.d / "a/f").write_text("local\n")
        self.g("commit", "-q", "-S", "-am", "fix(x): not pushed (#5)")
        call("handoff", "5", stdin="done")
        call("handoff", "7", stdin="done")
        self.assertEqual([g["body"] for g in s.got], [
            {"n": 5, "comment": "done", "pushed": {"before": start, "commits": on_main}},
            {"n": 7, "comment": "done"}])
        self.assertEqual(len(on_main), 3)

    def test_push_refuses_a_commit_without_ticket(self):
        os.chdir(self.d / "b")
        (self.d / "b/h").write_text("b\n")
        self.g("add", "h")
        self.g("commit", "-q", "-S", "-m", "feat(x): no ticket")
        with self.assertRaises(flowee.Refused):
            flowee.cmd_push()

    def test_subject_max_refuses_commit_and_push(self):
        long = "fix(x): " + "y" * 60  # 68 + " (#5)" = 73
        os.chdir(self.d / "b")
        before = self.g("rev-parse", "HEAD").strip()
        (self.d / "b/h").write_text("b\n")
        self.green()
        flowee._config = {"main_branch": "main", "subject_max": 72}
        with self.assertRaises(flowee.Refused) as r:
            flowee.cmd_commit(5, long, ["h"])
        self.assertIn("73 characters", str(r.exception))
        self.assertIn("limit is 72", str(r.exception))
        self.assertEqual(self.g("rev-parse", "HEAD").strip(), before)
        with contextlib.redirect_stdout(io.StringIO()):
            flowee.cmd_commit(5, long[:-1], ["h"])
        self.g("commit", "-q", "-S", "--amend", "-m", long + " (#5)")
        sha = self.g("rev-parse", "HEAD").strip()[:10]
        with self.assertRaises(flowee.Refused) as r:
            flowee.cmd_push()
        self.assertEqual(str(r.exception), f"the subject of {sha} is 73 characters, the limit is 72: shorten it before pushing")
        self.g("switch", "-q", "-c", "flowee/5")
        with self.assertRaises(flowee.Refused) as r:
            flowee.cmd_push()
        self.assertIn(f"{sha} is 73 characters", str(r.exception))
        self.assertEqual(self.g("ls-remote", "--heads", "origin").split(), [before, "refs/heads/main"])
        flowee._config = {"main_branch": "main"}
        self.g("switch", "-q", "main")
        with contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(flowee.cmd_push(), 0)
        self.assertEqual(self.g("ls-remote", "origin", "refs/heads/main").split()[0], self.g("rev-parse", "HEAD").strip())

    def test_gates_come_from_the_config_and_keep_their_own_logs(self):
        os.chdir(self.d / "a")
        os.environ["FLOWEE_GATES_LOGS"] = str(self.d / "logs")
        dirs = []
        for _ in range(2):
            with contextlib.redirect_stdout(io.StringIO()):
                self.assertEqual(flowee.cmd_gates(), 0)
            g = json.loads(flowee.gates_file().read_text())
            dirs.append(g["logs"])
            self.assertEqual((g["ok"], g["clean"], g["sha"]), (True, True, self.g("rev-parse", "HEAD").strip()))
        self.assertNotEqual(dirs[0], dirs[1])
        for d in dirs:
            self.assertEqual(os.listdir(d), ["one.log"])

    def test_busy_only_for_young_changes(self):
        os.chdir(self.d / "a")
        with contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(flowee.cmd_busy(), 0)
            (self.d / "a/f").write_text("dirty\n")
            self.assertEqual(flowee.cmd_busy(), 2)
            self.assertEqual(flowee.cmd_busy(now=os.path.getmtime(self.d / "a/f") + 3 * 3600), 0)


if __name__ == "__main__":
    unittest.main(verbosity=1)
