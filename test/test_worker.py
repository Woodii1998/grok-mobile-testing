import importlib.util
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

path = (
    Path(__file__).resolve().parents[1] / "skills/grok-mobile-testing/scripts/cloud.py"
)
spec = importlib.util.spec_from_file_location("worker", path)
worker = importlib.util.module_from_spec(spec)
spec.loader.exec_module(worker)


class WorkerTests(unittest.TestCase):
    def test_license_absent_stops_before_commands(self):
        with (
            TemporaryDirectory() as d,
            patch.object(worker.subprocess, "Popen") as command,
        ):
            with self.assertRaisesRegex(worker.Blocked, "license_required"):
                worker.android_root({"ANDROID_HOME": d})
            command.assert_not_called()

    def test_path_cannot_leave_checkout(self):
        with TemporaryDirectory() as d:
            root = Path(d)
            (root / "link").symlink_to(root.parent)
            for name in ("../other", "link/other", "/outside"):
                with self.assertRaises(worker.Blocked):
                    worker.inside(root, name)

    def test_junit(self):
        with TemporaryDirectory() as d:
            file = Path(d) / "test.xml"
            file.write_text('<testsuite tests="4" skipped="1" failures="1"/>')
            self.assertEqual(
                worker.junit([file]), dict(tests=4, skipped=1, failures=1, errors=0)
            )

    def test_child_has_no_interactive_input(self):
        check = worker.Check(
            dict(profile=dict(kind="native"), os="android", suite="tests", deadline=0)
        )
        with patch.object(worker.subprocess, "Popen") as spawn:
            spawn.return_value.wait.return_value = 0
            check.run("probe", "tool", "one argument", quiet=True)
            self.assertEqual(spawn.call_args.kwargs["stdin"], worker.subprocess.DEVNULL)
            self.assertFalse(spawn.call_args.kwargs.get("shell"))
            self.assertEqual(spawn.call_args.args[0], ("tool", "one argument"))

    def test_license_stops_on_substitutions(self):
        for message in [
            "Accept?",
            "License android-sdk-license:\nother\nAccept?",
            "License android-sdk-license:\nother\nAccept? Accept?",
        ]:
            with self.assertRaisesRegex(worker.Blocked, "license_required"):
                worker.match_license(message, worker.SDK_LICENSE)

    def test_scope_and_expiry(self):
        job = dict(
            os="android",
            profile=dict(repo="example-org/orbit"),
            sha="a" * 40,
            deadline=100,
        )
        with patch.object(worker.time, "time", return_value=10):
            a = dict(
                answer="y",
                repo=job["profile"]["repo"],
                sha=job["sha"],
                digest=worker.SDK_LICENSE,
                until=40,
            )
            worker.approved_inputs(a, job)
            for delta in [
                dict(until=0),
                dict(until=150),
                dict(sha="b" * 40),
                dict(answer=""),
                dict(repo="example-org/comet"),
            ]:
                with self.assertRaises(worker.Blocked):
                    worker.approved_inputs({**a, **delta}, job)

    def test_object_reuse_checks_content(self):
        with TemporaryDirectory() as d:
            src = Path(d)
            isolated = src / "isolated"
            isolated.mkdir()
            original = src / "asset"
            copy = isolated / "asset"
            original.write_bytes(b"example")
            expected = worker.digest(original)
            pointer = f"version https://git-lfs.github.com/spec/v1\noid sha256:{expected}\nsize 7\n"
            copy.write_text(pointer)
            check = worker.Check(
                dict(profile=dict(kind="native"), os="ios", suite="checks", deadline=0)
            )
            check.root = isolated
            with (
                patch.object(check, "get", return_value="asset\0"),
                patch.object(check, "emit") as emit,
            ):
                original.write_bytes(b"changed")
                check.local_objects(src)
                emit.assert_called_with("lfs_unavailable")
                self.assertEqual(copy.read_text(), pointer)
                original.write_bytes(b"example")
                check.local_objects(src)
                self.assertEqual(copy.read_bytes(), b"example")
                emit.assert_called_with("lfs_verified")
