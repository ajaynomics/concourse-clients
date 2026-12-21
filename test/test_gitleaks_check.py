"""Behavioural tests for bin/gitleaks-check and its bin/ci secret-scan wiring."""
import os
import pathlib
import re
import shutil
import subprocess
import sys
import tempfile
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[1]
SCRIPT = ROOT / "bin/gitleaks-check"
CONFIG = ROOT / ".gitleaks.toml"
CI_SCRIPT = ROOT / "bin/ci"


def synthetic_pat():
    # Assembled at runtime so this test file itself never carries a literal token.
    return "".join(["ghp_", "A1b2C3d4E5f6G7h8I9j0", "K1l2M3n4O5p6Q7r8"])


class GitleaksCheckTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix="gitleaks-check-")
        self.repo = pathlib.Path(self.tmp.name)
        self.git("init", "-q", "-b", "main")
        self.commit("README", "A repository.\n")
        self.base = self.git("rev-parse", "HEAD").strip()
        self.commit("settings.txt", "nothing here\n")

        self.fake_bin = self.repo / "fake-gitleaks"
        self.fake_bin.write_text(
            "#!/usr/bin/env python3\n"
            "import pathlib, sys\n"
            "args = sys.argv[1:]\n"
            "if '--report-path' in args:\n"
            "    pathlib.Path(args[args.index('--report-path') + 1]).write_text('[]')\n"
            "sys.exit(0)\n"
        )
        self.fake_bin.chmod(0o755)

    def tearDown(self):
        self.tmp.cleanup()

    def git(self, *args):
        res = subprocess.run(
            ["git", "-c", "user.name=Test", "-c", "user.email=test@example.com", *args],
            cwd=self.repo, capture_output=True, text=True,
        )
        if res.returncode != 0:
            raise RuntimeError(res.stdout + res.stderr)
        return res.stdout

    def commit(self, name, content):
        target = self.repo / name
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(content)
        self.git("add", name)
        self.git("commit", "-q", "-m", f"Add {name}")
        return self.git("rev-parse", "HEAD").strip()

    def run_check(self, gitleaks=None, base=None, env_override=None):
        cmd = [str(SCRIPT), base or self.base]
        if gitleaks is not None:
            cmd.append(str(gitleaks))
        env = os.environ.copy()
        if env_override is not None:
            env.update(env_override)
        return subprocess.run(
            cmd, cwd=self.repo, env=env,
            stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True,
        )

    def test_clean_commit_passes_with_pinned_gitleaks(self):
        res = self.run_check()
        self.assertEqual(res.returncode, 0, res.stdout)
        self.assertRegex(res.stdout, re.compile(r"no secrets", re.I))

    def test_synthetic_fake_key_fails_naming_rule_file_line_and_commit_never_secret(self):
        fake_key = synthetic_pat()
        before = self.git("rev-parse", "HEAD").strip()
        sha = self.commit("leak.txt", f"token = {fake_key}\n")

        res = self.run_check(base=before)
        self.assertNotEqual(res.returncode, 0, res.stdout)
        self.assertIn(f"github-pat leak.txt:1 (commit {sha[:8]})", res.stdout)
        self.assertNotIn(fake_key, res.stdout)

    def test_secret_under_test_path_is_still_flagged(self):
        fake_key = synthetic_pat()
        before = self.git("rev-parse", "HEAD").strip()
        sha = self.commit("test/fixture_leak.txt", f"token = {fake_key}\n")

        res = self.run_check(base=before)
        self.assertNotEqual(res.returncode, 0, res.stdout)
        self.assertIn(f"github-pat test/fixture_leak.txt:1 (commit {sha[:8]})", res.stdout)
        self.assertNotIn(fake_key, res.stdout)

    def test_unpinned_or_tampered_gitleaks_is_refused_via_arg_env_and_path(self):
        res_arg = self.run_check(self.fake_bin)
        self.assertNotEqual(res_arg.returncode, 0, res_arg.stdout)
        self.assertIn("checksum mismatch", res_arg.stdout)

        res_env = self.run_check(env_override={"GITLEAKS_BIN": str(self.fake_bin)})
        self.assertNotEqual(res_env.returncode, 0, res_env.stdout)
        self.assertIn("checksum mismatch", res_env.stdout)

        fake_path_dir = self.repo / "fake-path-bin"
        fake_path_dir.mkdir()
        (fake_path_dir / "git").symlink_to(shutil.which("git"))
        shutil.copy2(self.fake_bin, fake_path_dir / "gitleaks")
        env = os.environ.copy()
        env["GITLEAKS_BIN"] = ""
        env["PATH"] = str(fake_path_dir)
        res_path = subprocess.run(
            [sys.executable, str(SCRIPT), self.base],
            cwd=self.repo, env=env,
            stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True,
        )
        self.assertNotEqual(res_path.returncode, 0, res_path.stdout)
        self.assertIn("checksum mismatch", res_path.stdout)

    def test_missing_gitleaks_fails_loudly_never_skips(self):
        missing = self.repo / "does-not-exist-gitleaks"
        res_arg = self.run_check(missing)
        self.assertNotEqual(res_arg.returncode, 0, res_arg.stdout)
        self.assertNotRegex(res_arg.stdout, re.compile(r"\bskip", re.I))

        res_env = self.run_check(env_override={"GITLEAKS_BIN": str(missing)})
        self.assertNotEqual(res_env.returncode, 0, res_env.stdout)
        self.assertNotRegex(res_env.stdout, re.compile(r"\bskip", re.I))

        git_only = self.repo / "git-only-bin"
        git_only.mkdir()
        (git_only / "git").symlink_to(shutil.which("git"))
        env = os.environ.copy()
        env["GITLEAKS_BIN"] = ""
        env["PATH"] = str(git_only)
        res_path = subprocess.run(
            [sys.executable, str(SCRIPT), self.base],
            cwd=self.repo, env=env,
            stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True,
        )
        self.assertNotEqual(res_path.returncode, 0, res_path.stdout)
        self.assertIn("not found", res_path.stdout)

    def test_unknown_base_commit_fails_loudly(self):
        res = self.run_check(base="deadbeefdeadbeef")
        self.assertNotEqual(res.returncode, 0, res.stdout)
        self.assertIn("unknown base commit", res.stdout)

    def test_bin_ci_fails_loudly_on_leaked_secret_and_unpinned_binary(self):
        # Stage bin/ci + bin/gitleaks-check + .gitleaks.toml in the scratch repo so bin/ci runs against it.
        (self.repo / "bin").mkdir()
        shutil.copy2(CI_SCRIPT, self.repo / "bin/ci")
        shutil.copy2(SCRIPT, self.repo / "bin/gitleaks-check")
        shutil.copy2(CONFIG, self.repo / ".gitleaks.toml")
        self.git("add", "bin/ci", "bin/gitleaks-check", ".gitleaks.toml")
        self.git("commit", "-q", "-m", "Add CI secret scan")

        fake_key = synthetic_pat()
        before = self.git("rev-parse", "HEAD").strip()
        sha = self.commit("leaked_in_ci.txt", f"token = {fake_key}\n")

        env = os.environ.copy()
        env["CI_SUITES"] = "lint"
        env["CI_CHANGED_FROM"] = before
        leaked = subprocess.run(
            [str(self.repo / "bin/ci")], cwd=self.repo, env=env,
            stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True,
        )
        self.assertNotEqual(leaked.returncode, 0, leaked.stdout)
        self.assertIn(f"github-pat leaked_in_ci.txt:1 (commit {sha[:8]})", leaked.stdout)
        self.assertNotIn(fake_key, leaked.stdout)

        env_bad = env.copy()
        env_bad["GITLEAKS_BIN"] = str(self.fake_bin)
        tampered = subprocess.run(
            [str(self.repo / "bin/ci")], cwd=self.repo, env=env_bad,
            stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True,
        )
        self.assertNotEqual(tampered.returncode, 0, tampered.stdout)
        self.assertIn("checksum mismatch", tampered.stdout)

    def stage_ci(self):
        (self.repo / "bin").mkdir()
        shutil.copy2(CI_SCRIPT, self.repo / "bin/ci")
        shutil.copy2(SCRIPT, self.repo / "bin/gitleaks-check")
        shutil.copy2(CONFIG, self.repo / ".gitleaks.toml")
        self.git("add", "bin/ci", "bin/gitleaks-check", ".gitleaks.toml")
        self.git("commit", "-q", "-m", "Add CI secret scan")

    def run_ci(self):
        env = os.environ.copy()
        env["CI_SUITES"] = "lint"
        env.pop("CI_CHANGED_FROM", None)
        return subprocess.run(
            [str(self.repo / "bin/ci")], cwd=self.repo, env=env,
            stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True,
        )

    def test_bin_ci_scans_every_commit_since_the_branch_left_main(self):
        self.stage_ci()
        self.git("update-ref", "refs/remotes/origin/main", "HEAD")
        self.git("switch", "-q", "-c", "feature")
        fake_key = synthetic_pat()
        sha = self.commit("leaked_early.txt", f"token = {fake_key}\n")
        self.commit("later.txt", "a clean commit on top\n")

        res = self.run_ci()
        self.assertNotEqual(res.returncode, 0, res.stdout)
        self.assertIn(f"github-pat leaked_early.txt:1 (commit {sha[:8]})", res.stdout)
        self.assertNotIn(fake_key, res.stdout)

    def test_bin_ci_on_main_itself_still_scans_the_newest_commit(self):
        self.stage_ci()
        fake_key = synthetic_pat()
        sha = self.commit("leaked_on_main.txt", f"token = {fake_key}\n")
        self.git("update-ref", "refs/remotes/origin/main", "HEAD")

        res = self.run_ci()
        self.assertNotEqual(res.returncode, 0, res.stdout)
        self.assertIn(f"github-pat leaked_on_main.txt:1 (commit {sha[:8]})", res.stdout)

    def test_bin_ci_without_origin_main_or_a_base_fails_loudly(self):
        self.stage_ci()
        # A stand-in scan that records being run, so the test shows bin/ci stops
        # at the base step rather than scanning a narrower range.
        marker = self.repo / "scanned"
        (self.repo / "bin/gitleaks-check").write_text(f"#!/bin/sh\necho \"$1\" > {marker}\n")
        self.git("add", "bin/gitleaks-check")
        self.git("commit", "-q", "-m", "Record scans")

        res = self.run_ci()
        self.assertNotEqual(res.returncode, 0, res.stdout)
        self.assertIn("CI_CHANGED_FROM", res.stdout)
        self.assertFalse(marker.exists(), f"bin/ci scanned from {marker.read_text().strip() if marker.exists() else ''}")


if __name__ == "__main__":
    unittest.main()
