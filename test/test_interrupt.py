"""Offline cancellation checks. Do not start any mobile tools or cloud jobs."""

import hashlib
import importlib.util
import signal
import subprocess
import unittest
from pathlib import Path
from unittest.mock import call, patch
from tempfile import TemporaryDirectory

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

    def test_jvm_mirror_is_scoped_to_the_disposable_expo_test_invocation(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            project = root / "checkout"
            (project / "android").mkdir(parents=True)
            (project / "scripts").mkdir()
            (project / "scripts/android.mjs").touch()
            check = self.check
            check.root = project
            check.suite = "tests"
            check.profile["android"] = dict(dir="android", apk="app-debug.apk",
                channelScript="scripts/android.mjs", tasks=[":module:testDebugUnitTest"])
            with (patch.object(worker, "HERE", root),
                  patch.object(check, "android_setup", return_value="x86_64"),
                  patch.object(check, "run") as run,
                  patch.object(check, "gradle_tests", side_effect=worker.Blocked("failed")) as tests,
                  self.assertRaises(worker.Blocked)):
                check.android()
            self.assertNotIn("--init-script", run.call_args.args)
            args = tests.call_args.args
            self.assertIn(":module:testDebugUnitTest", args)
            script = Path(args[args.index("--init-script") + 1])
            self.assertEqual(script.parent, root)
            contents = script.read_text()
            self.assertIn("includeGroup 'org.robolectric'", contents)
            self.assertIn("includeModule 'com.facebook.react', 'react-android'", contents)
            self.assertIn("robolectric.dependency.repo.url", contents)
            self.assertNotIn("repositories.clear", contents)

    def test_gradle_diagnostics_distinguish_variants_from_downloads(self):
        local = b"could not resolve all files for runtimeclasspath: no matching variant of project"
        self.assertEqual(worker.gradle_hints(local), ["variant", "runtime"])
        remote = (b"could not resolve all files for compileclasspath: could not get "
                  b"'https://repo.maven.apache.org/private?key=do-not-log' status code 429")
        self.assertEqual(worker.gradle_hints(remote), [
            "network", "repo_throttled", "maven_central", "compile",
        ])
        self.assertFalse(worker.gradle_hints(b"could not resolve all dependencies"))

    def test_android_batch_gradle_uses_spare_time_but_keeps_the_absolute_deadline(self):
        check = self.check
        check.job.update(androidManaged=True, preview="batch", deadline=1200)
        self.assertEqual(check.gradle_timeout("build"), 2400)
        self.assertEqual(check.gradle_timeout("android_tests"), 2400)
        self.assertEqual(check.gradle_timeout("jvm"), 900)
        with (
            patch.object(worker.time, "time", return_value=1080),
            patch.object(worker.subprocess, "Popen") as spawn,
            patch.object(check, "emit"),
        ):
            spawn.return_value.wait.return_value = 0
            check.run("android_tests", "example", timeout=check.gradle_timeout("android_tests"))
            spawn.return_value.wait.assert_called_once_with(timeout=120)
        self.assertEqual(check.job["deadline"], 1200)
        for managed, mode in [(False, "batch"), (True, "view"), (True, "control")]:
            check.job.update(androidManaged=managed, preview=mode)
            self.assertEqual(check.gradle_timeout("build"), 1500)
            self.assertEqual(check.gradle_timeout("android_tests"), 900)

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


class AndroidPreparationTests(unittest.TestCase):
    def setUp(self):
        self.check = worker.Check(dict(id="sample", profile=dict(kind="native", repo="example/repo"),
                                       os="android", suite="tests", deadline=9_000_000_000,
                                       sha="a" * 40, androidImage=True))
        self.check.job["sdkInput"] = dict(
            sha="a" * 40, repo="example/repo", digest=worker.SDK_LICENSE,
            answer="y", until=8_000_000_000)
        self.packages = worker.android_packages("27.1.12297006")

    def build_image(self, base, output, rc=0, verify_error=None):
        # Exercise the image entry point, installer prompt parser and cleanup.
        (base / "cmdline-tools").mkdir()
        with (
            patch.object(worker, "BASE", base),
            patch.object(worker, "HERE", base),
            patch.object(worker, "SDK_LICENSE", hashlib.sha256(b"reviewed").hexdigest()),
            patch.object(worker.sys, "argv", ["cloud.py", "--android-image", "27.1.12297006"]),
            patch.object(worker.signal, "alarm"),
            patch.object(worker, "verify_packages"),
            patch.object(worker, "download", side_effect=lambda url, dest, digest: dest.touch()),
            patch.object(worker.Check, "run"),
            patch.object(worker.Check, "emit") as emit,
            patch.object(worker.Check, "verify_sdk", side_effect=verify_error) as verify,
            patch.object(worker.subprocess, "Popen") as spawn,
        ):
            child = spawn.return_value
            child.stdout.read1.side_effect = [*output, b""]
            child.wait.return_value = rc
            self.assertEqual(worker.main(), 0)
            self.assertEqual(spawn.call_args.kwargs["stdin"], subprocess.DEVNULL)
            child.stdin.write.assert_not_called()
            return emit.call_args.args[0], verify.call_count

    def test_image_defers_a_reviewed_prompt_to_an_authorized_runtime(self):
        for output in ([b"License android-sdk-license:\nreviewed\nAcc", b"ept?"],
                       [b"Package unavailable because its license was not accepted."]):
            with self.subTest(output=output), TemporaryDirectory() as d:
                base = Path(d)
                self.assertEqual(self.build_image(base, output, 1), ("sdk_image_deferred", 0))
                self.assertFalse((base / "sdk").exists())
                self.assertFalse((base / "instance").exists())
        with (TemporaryDirectory() as d, patch.object(worker, "BASE", Path(d)),
              patch.object(self.check, "provision") as install):
            self.check.job["sdkInput"]["until"] = 0
            with self.assertRaisesRegex(worker.Blocked, "license_required"):
                self.check.prepare_sdk(self.packages)
            install.assert_not_called()

    def test_image_marks_only_a_successfully_verified_sdk(self):
        with TemporaryDirectory() as d:
            base = Path(d)
            self.assertEqual(self.build_image(base, [b"installed"]), ("sdk_no_prompt", 1))
            self.assertTrue((base / "sdk").is_dir())
            self.assertEqual(len((base / "instance").read_bytes()), 32)

    def test_image_never_defers_changed_terms_or_broken_packages(self):
        for output, rc, error, reason in [
            ([b"License android-sdk-license:\nchanged\nAccept?"], 1, None, "license_required"),
            ([b"installation failed"], 1, None, "sdk_missing"),
            ([], 0, worker.Blocked("identity_mismatch"), "identity_mismatch"),
            ([], 0, worker.Blocked("license_required"), "license_required"),
        ]:
            with self.subTest(reason=reason), TemporaryDirectory() as d:
                with self.assertRaisesRegex(worker.Blocked, reason):
                    self.build_image(Path(d), output, rc, error)
                self.assertFalse((Path(d) / "instance").exists())

    def test_image_missing_and_license_mismatch(self):
        with (TemporaryDirectory() as d, patch.object(worker, "BASE", Path(d)),
              patch.object(self.check, "provision") as install,
              patch.object(self.check, "emit")):
            self.check.prepare_sdk(self.packages)
            install.assert_called_once()
            self.assertNotIn("sdkInput", self.check.job)
            with self.assertRaisesRegex(worker.Blocked, "license_required"):
                self.check.prepare_sdk(self.packages)

    def test_cached_image_revalidates_terms_and_fails_closed(self):
        with (TemporaryDirectory() as d, patch.object(worker, "BASE", Path(d)),
              patch.object(worker, "verify_packages") as manifests,
              patch.object(self.check, "provision") as install,
              patch.object(self.check, "emit") as emit,
              patch.object(self.check, "verify_sdk") as verify):
            (Path(d) / "instance").write_bytes(b"m" * 32)
            scoped = self.check.job["sdkInput"]
            self.assertEqual(self.check.prepare_sdk(self.packages), Path(d) / "sdk")
            manifests.assert_called_once()
            verify.assert_called_once()
            self.assertEqual(emit.call_args.args[0], "sdk_image")
            self.check.job["sdkInput"] = scoped
            verify.side_effect = worker.Blocked("license_required")
            with self.assertRaisesRegex(worker.Blocked, "license_required"):
                self.check.prepare_sdk(self.packages)
            install.assert_not_called()

    def test_missing_component_after_verification_never_runs_unscoped_repair(self):
        with (TemporaryDirectory() as d, patch.object(worker, "HERE", Path(d)),
              patch.object(self.check, "run") as command):
            sdk = Path(d) / "sdk"
            cli = sdk / "cmdline-tools/latest/bin"
            cli.mkdir(parents=True)
            (cli / "sdkmanager").touch()
            java = Path(d) / "java"
            java.mkdir()
            (java / "release").write_text('JAVA_VERSION="17.0.1"')
            self.check.env["JAVA_HOME"] = str(java)
            self.check.profile["android"] = {"ndk": "27.1.12297006"}
            self.check.sdk = sdk
            self.check.managed_sdk = True
            with self.assertRaisesRegex(worker.Blocked, "sdk_missing"):
                self.check.android_setup()
            command.assert_not_called()
