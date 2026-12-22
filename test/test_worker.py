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

    def test_gradle_keeps_failure_and_reports_only_case_digest(self):
        with TemporaryDirectory() as d:
            check = worker.Check(
                dict(
                    profile=dict(kind="native", android=dict(dir="client")),
                    os="android",
                    suite="tests",
                    deadline=0,
                )
            )
            check.root = Path(d)
            reports = (
                check.root / "client/app/build/outputs/androidTest-results/connected"
            )
            reports.mkdir(parents=True)
            report = reports / "TEST-device.xml"
            report.write_text(
                '<testsuite tests="2" failures="1"><testcase name="TestPrivate"><failure>not for output</failure></testcase></testsuite>'
            )
            with (
                patch.object(check, "emit") as emit,
                patch.object(check, "run", side_effect=worker.Blocked("timeout")),
            ):
                with self.assertRaisesRegex(worker.Blocked, "timeout"):
                    check.gradle_tests("android_tests", "example")
                emit.assert_any_call("junit", tests=2, failures=1, errors=0, skipped=0)
                emit.assert_any_call(
                    "failed_case",
                    "failed",
                    1,
                    digest=worker.hashlib.sha256(b"testprivate").hexdigest(),
                )
                self.assertNotIn("not for output", str(emit.call_args_list))

    def test_missing_empty_or_untrusted_reports_cannot_pass(self):
        with TemporaryDirectory() as d:
            check = worker.Check(
                dict(
                    profile=dict(kind="native", android=dict(dir="client")),
                    os="android",
                    suite="tests",
                    deadline=0,
                )
            )
            check.root = Path(d)
            reports = check.root / "client/app/build/test-results"
            reports.mkdir(parents=True)
            with patch.object(check, "emit"), patch.object(check, "run"):
                for xml in (
                    None,
                    '<testsuite tests="2" skipped="2"/>',
                    '<!DOCTYPE report><testsuite tests="3"/>',
                    '<testsuite tests="3"><testcase name="bad"><error/></testcase></testsuite>',
                ):
                    if xml:
                        (reports / "TEST-app.xml").write_text(xml)
                    with self.assertRaises(worker.Blocked):
                        check.gradle_tests("jvm", "example")

    def test_core_counts_skips_without_exposing_private_reasons(self):
        class Sample(unittest.TestCase):
            def test_ok(self):
                pass

            def test_unset(self):
                self.skipTest("EXAMPLE_INPUT not set in private directory")

            def test_data(self):
                self.skipTest("private assets not materialized")

            def test_other(self):
                self.skipTest("private details")

        suite = unittest.defaultTestLoader.loadTestsFromTestCase(Sample)
        result = unittest.TestResult()
        suite.run(result)
        report = worker.core_report(result)
        self.assertEqual(
            report,
            {
                "tests": 4,
                "skipped": 3,
                "errors": 0,
                "failures": 0,
                "skip_input_unset": 1,
                "skip_data_unavailable": 1,
                "skip_other": 1,
            },
        )
        self.assertNotIn("private", str(report))

    def test_core_preserves_filtered_totals_on_failure(self):
        import json

        report = {
            "tests": 3,
            "skipped": 1,
            "failures": 1,
            "errors": 0,
            "skip_input_unset": 1,
            "skip_data_unavailable": 0,
            "skip_other": 0,
        }
        with TemporaryDirectory() as d, patch.object(worker, "HERE", Path(d)):
            check = worker.Check(
                {"profile": {"kind": "native"}, "os": "ios", "suite": "core"}
            )
            (Path(d) / "core-summary.json").write_text(json.dumps(report))
            with (
                patch.object(check, "run", side_effect=worker.Blocked("timeout")),
                patch.object(check, "emit") as emit,
            ):
                with self.assertRaisesRegex(worker.Blocked, "timeout"):
                    check.core_tests(Path(d))
                emit.assert_any_call(
                    "native_core_summary", tests=3, skipped=1, failures=1, errors=0
                )
                emit.assert_any_call("skip_input_unset", skipped=1)

    def test_core_rejects_missing_zero_or_untrusted_totals(self):
        import json

        good = {
            "tests": 2,
            "skipped": 0,
            "failures": 0,
            "errors": 0,
            "skip_input_unset": 0,
            "skip_data_unavailable": 0,
            "skip_other": 0,
        }
        with TemporaryDirectory() as d, patch.object(worker, "HERE", Path(d)):
            check = worker.Check(
                {"profile": {"kind": "native"}, "os": "ios", "suite": "core"}
            )
            path = Path(d) / "core-summary.json"
            with patch.object(check, "run"), patch.object(check, "emit") as emit:
                for invalid in [
                    None,
                    {},
                    dict(good, tests=0),
                    dict(good, skipped=1),
                    dict(good, skip_other="private"),
                    dict(good, extra="private"),
                ]:
                    if invalid is not None:
                        path.write_text(json.dumps(invalid))
                    with self.assertRaises(worker.Blocked):
                        check.core_tests(Path(d))
                self.assertNotIn("private", str(emit.call_args_list))
                path.write_text(json.dumps(good))
                check.core_tests(Path(d))
                emit.assert_called_with(
                    "native_core_summary", tests=2, skipped=0, failures=0, errors=0
                )

    def test_core_discovery_reports_a_real_skip_and_exit_status(self):
        import contextlib
        import io
        import json
        import sys

        with TemporaryDirectory() as d, patch.object(worker, "HERE", Path(d)):
            core = Path(d) / "core"
            core.mkdir()
            (core / "test_example_suite.py").write_text(
                "import unittest\n"
                "class Example(unittest.TestCase):\n"
                "    def test_ok(self): pass\n"
                "    def test_missing(self): self.skipTest('private input not set')\n"
                "    def test_failure(self): self.fail('private failure')\n"
            )
            with (
                patch.object(sys, "path", sys.path.copy()),
                patch.dict(sys.modules),
                patch.object(unittest, "defaultTestLoader", unittest.TestLoader()),
                contextlib.redirect_stderr(io.StringIO()),
            ):
                self.assertEqual(worker.run_core_tests(str(core)), 1)
            raw = (Path(d) / "core-summary.json").read_text()
            self.assertNotIn("private", raw)
            summary = json.loads(raw)
            self.assertEqual(summary["tests"], 3)
            self.assertEqual(summary["failures"], 1)
            self.assertEqual(summary["skipped"], 1)
            self.assertEqual(summary["skip_input_unset"], 1)
