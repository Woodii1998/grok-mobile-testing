import hashlib
import importlib.util
import subprocess
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

path = (
    Path(__file__).resolve().parents[1] / "skills/grok-mobile-testing/scripts/cloud.py"
)
spec = importlib.util.spec_from_file_location("worker", path)
worker = importlib.util.module_from_spec(spec)
spec.loader.exec_module(worker)


class WorkspaceTests(unittest.TestCase):
    def test_pinned_tree_in_isolated_checkout(self):
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            source = root / "fixture"
            source.mkdir()

            def git(*args):
                return (
                    subprocess.check_output(
                        [
                            "git",
                            "-c",
                            "core.hooksPath=/dev/null",
                            "-c",
                            "commit.gpgSign=false",
                            "-c",
                            "user.email=fixture@example.invalid",
                            "-c",
                            "user.name=Fixture",
                            *args,
                        ],
                        cwd=source,
                    )
                    .strip()
                    .decode()
                )

            git("init", "-q", "--template=")
            file = source / "sample"
            file.write_text("base\n")
            git("add", "sample")
            git("commit", "-qm", "base")
            base = git("rev-parse", "HEAD")
            file.write_text("local\n")
            git("add", "sample")
            tree = git("write-tree")
            delta = subprocess.check_output(
                ["git", "diff", "--cached", "--binary"], cwd=source
            )
            git("reset", "--hard", "HEAD")
            overlay = {
                "tree": tree,
                "bytes": len(delta),
                "digest": hashlib.sha256(delta).hexdigest(),
            }
            job = {
                "os": "ios",
                "suite": "checks",
                "sha": base,
                "id": "fixture",
                "deadline": time.time() + 90,
                "profile": {"kind": "expo", "repo": "example/fixture"},
                "workspace": overlay,
            }
            with (
                patch.object(worker, "HERE", root),
                patch.object(worker.Path, "cwd", return_value=source),
            ):
                run = worker.Check(job)
                run.emit = Mock()
                run.relay_tools = Mock()
                run.open_relay = Mock()
                run.open_relay.return_value.wait.return_value = 0
                temp = root / "workspace.patch"
                temp.write_bytes(delta)
                run.source()
                self.assertEqual(file.read_text(), "base\n")
                self.assertEqual((run.root / "sample").read_text(), "local\n")
                run.emit.assert_any_call(
                    "workspace_tree", sha=tree, digest=overlay["digest"]
                )
                self.assertFalse(temp.exists())
                overlay["tree"] = "0" * 40
                with self.assertRaises(worker.Blocked):
                    run.verify()
                overlay["tree"] = tree
                (run.root / "sample").write_text("drift\n")
                with self.assertRaises(worker.Blocked):
                    run.verify()
                temp.write_bytes(b"!" + delta[1:])
                with self.assertRaisesRegex(worker.Blocked, "source_mismatch"):
                    run.receive_workspace(overlay)
                self.assertFalse(temp.exists())
