"""Pull request CI scope: changed paths choose bin/ci suites, failing closed."""
import importlib.machinery
import importlib.util
import pathlib
import re
import subprocess
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[1]


def scope(paths):
    return subprocess.run(["python3", str(ROOT / "script/ci-scope")], input="".join(p + "\n" for p in paths),
                          capture_output=True, text=True, check=True).stdout.strip()


class CiScopeTest(unittest.TestCase):
    def test_pull_request_paths_choose_only_their_suites(self):
        for paths, suites in [
            (["docs/developer-quickstart.md"], "lint"),
            (["README.md", "test/test_release.py", "adapters/muse/test_v2.py"], "lint"),
            (["cli/src/owner.ts", "cli/test/owner.test.ts"], "cli"),
            (["pi/concourse-v3/src/http.ts"], "cli,pi"),
        ]:
            with self.subTest(paths=paths):
                self.assertEqual(f"suites={suites}", scope(paths))

    def test_unknown_or_shared_paths_and_an_empty_diff_run_everything(self):
        for paths in (["bin/ci"], ["bin/gitleaks-check"], [".gitleaks.toml"], ["script/concourse-v3"], ["script/ci-scope"], [".github/workflows/ci.yml"], ["qualification/pi152/README.md"],
                      ["public/connectors/muse/v1/SHA256SUMS"], ["cli/README.md", "NEW-FILE"], []):
            with self.subTest(paths=paths):
                self.assertEqual("suites=full", scope(paths))

    def test_every_suite_it_chooses_is_one_bin_ci_runs(self):
        loader = importlib.machinery.SourceFileLoader("ci_scope", str(ROOT / "script/ci-scope"))
        module = importlib.util.module_from_spec(importlib.util.spec_from_loader("ci_scope", loader))
        loader.exec_module(module)
        chosen = {suite for _, suites in module.RULES for suite in suites}
        runs = set(re.findall(r"\bsuite (\w+)", (ROOT / "bin/ci").read_text()))
        self.assertTrue(chosen)
        self.assertLessEqual(chosen, runs, "script/ci-scope names a suite bin/ci never runs, so its paths go untested")


if __name__ == "__main__":
    unittest.main()
