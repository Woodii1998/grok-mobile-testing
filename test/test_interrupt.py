"""Offline cancellation checks. Do not start any mobile tools or cloud jobs."""

import importlib.util
import signal
import subprocess
import unittest
from pathlib import Path
from unittest.mock import call, patch

path = (
    Path(__file__).resolve().parents[1] / "skills/grok-mobile-testing/scripts/cloud.py"
)
spec = importlib.util.spec_from_file_location("worker", path)
worker = importlib.util.module_from_spec(spec)
spec.loader.exec_module(worker)


class CancellationTests(unittest.TestCase):
    def setUp(self):
        self.check = worker.Check(
            {
                "profile": {"kind": "native"},
                "os": "android",
                "suite": "checks",
                "deadline": 0,
            }
        )

    def test_timeout_or_signal_kills_group_and_reaps_before_reporting(self):
        for error in (
            worker.Blocked("timeout"),
            subprocess.TimeoutExpired("tool", 1),
            KeyboardInterrupt(),
        ):
            with (
                self.subTest(error=type(error).__name__),
                patch.object(worker.subprocess, "Popen") as spawn,
                patch.object(worker.os, "killpg") as kill,
                patch.object(self.check, "emit") as emit,
            ):
                child = spawn.return_value
                child.returncode = None
                child.wait.side_effect = [error, -signal.SIGKILL]
                kill.side_effect = lambda *_, proc=child: self.assertEqual(
                    proc.wait.call_count, 1
                )
                expected = (
                    KeyboardInterrupt
                    if isinstance(error, KeyboardInterrupt)
                    else worker.Blocked
                )
                with self.assertRaises(expected):
                    self.check.run("probe", "tool")
                self.assertTrue(spawn.call_args.kwargs["start_new_session"])
                kill.assert_called_once_with(child.pid, signal.SIGKILL)
                self.assertEqual(child.wait.call_args_list, [call(timeout=1), call()])
                self.assertFalse(self.check.children)
                if expected is worker.Blocked:
                    self.assertEqual(emit.call_args.args[:3], ("probe", "timeout", 124))

    def test_missing_group_still_reaps_and_preserves_original_error(self):
        with (
            patch.object(worker.subprocess, "Popen") as spawn,
            patch.object(worker.os, "killpg", side_effect=ProcessLookupError),
        ):
            child = spawn.return_value
            child.returncode = None
            child.wait.side_effect = [OSError("interrupted"), 0]
            with self.assertRaisesRegex(OSError, "interrupted"):
                self.check.run("inspect", "tool", capture=True, quiet=True)
            self.assertEqual(child.wait.call_count, 2)
            self.assertFalse(self.check.children)

    def test_completed_commands_are_left_alone_and_services_stay_registered(self):
        with (
            patch.object(worker.subprocess, "Popen") as spawn,
            patch.object(worker.os, "killpg") as kill,
            patch.object(self.check, "emit"),
        ):
            child = spawn.return_value
            child.wait.return_value = 0
            child.returncode = 0
            self.check.run("probe", "tool", quiet=True)
            self.assertFalse(self.check.children)
            child.wait.side_effect = worker.Blocked("timeout")
            with self.assertRaises(worker.Blocked):
                self.check.run("probe", "tool")
            kill.assert_not_called()
            self.assertFalse(self.check.children)
            service = self.check.run("service", "tool", spawn=True)
            self.assertEqual(self.check.children, [service])
            self.assertEqual(child.wait.call_count, 2)
