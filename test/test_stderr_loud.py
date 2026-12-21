import os
import stat
import subprocess
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent


class StderrPreservationTest(unittest.TestCase):
    def test_launcher_preserves_node_stderr_on_failure(self):
        with tempfile.TemporaryDirectory() as tmp:
            fake_node = Path(tmp) / "fake-node"
            fake_node.write_text("#!/bin/sh\necho 'synthetic node crash: missing libicu' >&2\nexit 127\n")
            fake_node.chmod(0o755)
            env = {**os.environ, "CONCOURSE_V3_NODE": str(fake_node)}
            res = subprocess.run(
                [str(ROOT / "script/concourse-v3"), "--help"],
                capture_output=True,
                text=True,
                env=env,
            )
            self.assertEqual(res.returncode, 1)
            self.assertIn("synthetic node crash: missing libicu", res.stderr)
            self.assertIn("Concourse v3 requires Node >=24", res.stderr)

    def test_smoke_preserves_openssl_stderr_on_failure(self):
        with tempfile.TemporaryDirectory() as tmp:
            shim = Path(tmp) / "bin"
            shim.mkdir()
            cli_version = subprocess.check_output(
                [os.environ.get("CONCOURSE_V3_NODE", "node"), "-p", f"require('{ROOT / 'cli/package.json'}').version"],
                text=True,
            ).strip()
            fake_npm = shim / "npm"
            fake_npm.write_text(
                "#!/bin/sh\n"
                "case \"$1\" in\n"
                "  pack)\n"
                "    shift\n"
                "    while [ $# -gt 0 ]; do\n"
                "      if [ \"$1\" = --pack-destination ]; then dest=$2; shift 2; else shift; fi\n"
                "    done\n"
                "    : > \"$dest/concourse-cli-0.0.0.tgz\"\n"
                "    ;;\n"
                "  install)\n"
                "    mkdir -p node_modules/.bin\n"
                "    cat > node_modules/.bin/concourse <<'CLI'\n"
                "#!/bin/sh\n"
                "case \"$1\" in\n"
                "  --help) echo 'Usage: concourse COMMAND' ;;\n"
                f"  --version) echo '{cli_version}' ;;\n"
                "  frobnicate) exit 64 ;;\n"
                "esac\n"
                "CLI\n"
                "    chmod +x node_modules/.bin/concourse\n"
                "    ;;\n"
                "esac\n"
            )
            fake_npm.chmod(0o755)
            fake_openssl = shim / "openssl"
            fake_openssl.write_text("#!/bin/sh\necho 'openssl: synthetic config error' >&2\nexit 1\n")
            fake_openssl.chmod(0o755)
            node_bin = os.environ.get("CONCOURSE_V3_NODE") or subprocess.check_output(["which", "node"], text=True).strip()
            env = {
                **os.environ,
                "CONCOURSE_V3_NODE": node_bin,
                "PATH": f"{shim}:{Path(node_bin).parent}:/usr/bin:/bin",
            }
            res = subprocess.run(
                [str(ROOT / "cli/script/smoke.sh")],
                capture_output=True,
                text=True,
                env=env,
            )
            self.assertNotEqual(res.returncode, 0)
            self.assertIn("openssl: synthetic config error", res.stderr)


if __name__ == "__main__":
    unittest.main()
