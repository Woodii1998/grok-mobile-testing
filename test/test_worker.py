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
