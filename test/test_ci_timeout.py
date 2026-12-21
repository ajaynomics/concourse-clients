"""bin/ci timeout tests."""
from concurrent.futures import ThreadPoolExecutor as Pool
from pathlib import Path
import os, shutil, signal, subprocess as sp, tempfile, time, unittest

CI = (Path(__file__).parents[1] / "bin/ci").read_text()
NT = lambda n, b: f'import{{test}}from"node:test";test("{n}",()=>{{{b}}})\n'
PY = lambda n, b: f"import time,unittest\nclass T(unittest.TestCase):\n def {n}(s):{b}\n"
CASES = [
    ("pi", "pi/concourse-v3/test/ok.test.ts", "hung pi fixture"),
    ("cli", "cli/test/ok.test.ts", "hung cli fixture"),
    ("lint", "test/test_ok.py", "test_hung_root"),
    ("lint", "adapters/muse/test_ok.py", "test_hung_muse"),
    ("lint", "bin/gitleaks-check", ""), ("pi", "script/concourse-v3", ""),
    ("pi", "pi/concourse-v3/node_modules/typescript/bin/tsc", ""),
    ("cli", "cli/ts/bin/tsc", ""), ("cli", "cli/script/smoke.sh", ""),
]
DEV = '{"devDependencies":{"typescript":"file:./ts"}}'
# bin/ci runs npm from node's directory. Under heavy parallel load a real `npm ci` outlasted a 1s step,
# so this one does only what `npm ci --prefix cli` does for the fixture: link typescript to ./ts.
NPM = "#!/bin/sh\nmkdir -p cli/node_modules && ln -sfn ../ts cli/node_modules/typescript\n"
FX = lambda rel, n=None: (
    NT(n or "ok", "return new Promise(()=>{})" if n else "") if ".ts" in rel else
    PY(n or "test_ok", "time.sleep(60)" if n else "pass") if ".py" in rel else
    ("setTimeout(()=>{},6e4)\n" if n is not None else "") if "tsc" in rel else
    "#!/bin/sh\n" + ("sleep 60\n" if n is not None else "")
)
BASE = {
    **{rel: FX(rel) for _, rel, _ in CASES}, "bin/ci": CI, "cli/test/resolve-sdk.mjs": "",
    "cli/ts/package.json": '{"name":"typescript","version":"1.0.0"}', "cli/package.json": DEV,
    "cli/package-lock.json": '{"lockfileVersion":3,"packages":{"":' + DEV + ',"ts":{"version":"1.0.0"},"node_modules/typescript":{"resolved":"ts","link":true}}}',
}

# Ubuntu 26.04's timeout (uutils): -k kills only the command itself, in timeout's own process group, and leaves
# what the command started. The sleep then held bin/ci's output open, so GitHub's CI never saw the step end.
KILLS_CHILD_ONLY = """#!/usr/bin/env python3
import os, subprocess, sys
os.setpgid(0, 0)
step = subprocess.Popen(sys.argv[4:])
try: sys.exit(step.wait(float(sys.argv[3][:-1])))
except subprocess.TimeoutExpired: step.kill(); sys.exit(137)
"""


def run(ov, suites, ms="900", step="1", guard=10):
    with tempfile.TemporaryDirectory() as td:
        r = Path(td)
        for rel, txt in (BASE | ov).items():
            p = r / rel; p.parent.mkdir(parents=True, exist_ok=True); p.write_text(txt)
            if txt.startswith("#!"): p.chmod(0o755)
        sp.run("git init -q && git add .", cwd=r, shell=True, check=True)
        node = r / ".bin"; node.mkdir(exist_ok=True); (node / "node").symlink_to(shutil.which("node"))
        (node / "npm").write_text(NPM); (node / "npm").chmod(0o755)
        env = os.environ | {"CI_SUITES": suites, "CI_CHANGED_FROM": "HEAD", "CONCOURSE_V3_NODE": str(node / "node")}
        env.pop("CI_TEST_TIMEOUT_MS", None); env.pop("CI_STEP_TIMEOUT_S", None)
        if ms is not None: env["CI_TEST_TIMEOUT_MS"] = ms
        if step is not None: env["CI_STEP_TIMEOUT_S"] = step
        t0 = time.monotonic()
        with sp.Popen([r / "bin/ci"], cwd=r, env=env, stdout=sp.PIPE, stderr=sp.STDOUT, text=True, start_new_session=True) as pr:
            try: out = pr.communicate(timeout=guard)[0]; return pr.returncode, out, time.monotonic() - t0
            except sp.TimeoutExpired: os.killpg(pr.pid, signal.SIGKILL); pr.wait(); raise


class CiTimeoutTest(unittest.TestCase):
    def test_hung_runners(self):
        with Pool(9) as p:
            f = lambda c: run({c[1]: FX(c[1], c[2])}, c[0], "900", "8" if ".ts" in c[1] else "1")
            for (_, rel, name), (rc, out, dt) in zip(CASES, p.map(f, CASES)):
                with self.subTest(r=rel):
                    self.assertLess(dt, 5.0 if ".ts" in rel else 8.0, out)
                    if ".ts" in rel: self.assertTrue(rc and "bin/ci: timed out" not in out, out)
                    else: self.assertTrue(rc in (124, 137) and "timed out" in out, out)
                    if name: self.assertIn(name, out)

    def test_leaked_handle_and_sigkill(self):
        leak = NT("leak", "") + "setInterval(() => {}, 1000);\n"
        jobs = [
            ("pi", {CASES[0][1]: leak}, "pi/concourse-v3/test/ok.test.ts", (124, 137), 10),
            ("cli", {CASES[1][1]: leak}, "test/ok.test.ts", (124, 137), 10),
            ("lint", {"bin/gitleaks-check": '#!/bin/sh\ntrap "" TERM\nsleep 60\n'}, "gitleaks-check", (137,), 12),
        ]
        with Pool(3) as p:
            res = p.map(lambda j: run(j[1], j[0], "900", "1", j[4]), jobs)
            for (_, _, tag, codes, _), (rc, out, _) in zip(jobs, res):
                with self.subTest(tag=tag):
                    self.assertIn(rc, codes, out); self.assertIn("timed out", out); self.assertIn(tag, out)
                    self.assertNotIn(": npm ci", out, "the step's second goes to the test, not to installing it")

    def test_nothing_a_killed_step_started_outlives_it(self):
        rc, out, _ = run({".bin/timeout": KILLS_CHILD_ONLY, "bin/gitleaks-check": "#!/bin/sh\nsleep 60\n"}, "lint", guard=8)
        self.assertEqual(rc, 137, out); self.assertIn("timed out", out)

    def test_step_exceeds_test_timeout(self):
        rc, out, _ = run({"bin/gitleaks-check": "#!/bin/sh\nsleep 2\n"}, "lint", "200", "5", 10)
        self.assertFalse(rc, out)

    def test_default_and_invalid(self):
        chk = NT("d", 'if(!process.execArgv.includes("--test-timeout=45000"))throw 1')
        for ms, step in ((None, None), ("45000", "600")):
            rc, out, _ = run({CASES[0][1]: chk, CASES[1][1]: chk}, "full", ms, step, 20)
            self.assertFalse(rc, out)
        for bad in ("0", "010", "-5", "abc", "45001", "9" * 20):
            rc, out, _ = run({}, "lint", bad, "5")
            self.assertTrue(rc and "CI_TEST_TIMEOUT_MS" in out and "integer" not in out, out)
        for bad in ("0", "010", "-1", "abc", "601", "9" * 20):
            rc, out, _ = run({}, "lint", "900", bad)
            self.assertTrue(rc and "CI_STEP_TIMEOUT_S" in out and "integer" not in out, out)
