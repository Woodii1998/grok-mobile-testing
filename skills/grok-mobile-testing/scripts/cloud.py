"""One bounded verification in a disposable Grok Build workspace. Never run on a developer host."""

import base64
import hashlib
import json
import os
import pathlib
import platform
import plistlib
import re
import shutil
import signal
import subprocess
import sys
import tarfile
import tempfile
import time
import urllib.request
import xml.etree.ElementTree as ET

Path = pathlib.Path
HERE = Path(__file__).resolve().parent
EMU = "def2e0d87a60857ba5a303750bcb7de9f5fc7185"
EMU_HASH = "823c0a64204a79ae4a1d365a9ece4d05a6b90b88000c83e2a3615d06e29ee99a"
BUN = {
    (
        "darwin-aarch64",
        "1.3.7",
    ): "Mh78f4B+vNTOhFpI7RWHRWDqSKTnFXj/MauRx7I/GmNwEfw56sUx98gWRwXyF4lkW+9VNU+33wuw6E+M22W66w==",
    (
        "linux-x64",
        "1.3.7",
    ): "uttKQ/eIRVGc4uBtLRqmQqXGf57/dmQaF0AEd37RQNRRRd1P/VYnFMiMcVaot3HJ6IFjHjGtcPO9ekT49LxBYQ==",
    (
        "linux-x64",
        "1.3.13",
    ): "UwttIUXoe9fS+40OcjoaRHgZw+HCPFqBVWEXkXqAJ3W7wA0XPZrWsoMAD9sGh3TaLqrwdiMo5xPogwpXhOtVXA==",
}
CF = {
    "ios": (
        "darwin-arm64.tgz",
        "9a01239dc2fbdb1af4b7ea7230db612069ae2e6a2ca4466ee70e18b04b7156e3",
    ),
    "android": (
        "linux-amd64",
        "758796d8fdea3c095a6899865e50a7a80b99d12d63a6e0e881ac14dcb1da51c2",
    ),
}


class Blocked(Exception):
    pass


class ImageNeedsInput(Exception):
    """The reviewed SDK needs a response only the scoped runtime can provide."""


def require(ok, code="failed"):
    if not ok:
        raise Blocked(code)


def digest(file):
    h = hashlib.sha256()
    with open(file, "rb") as f:
        for part in iter(lambda: f.read(1024 * 1024), b""):
            h.update(part)
    return h.hexdigest()


def download(url, dest, expected):
    with urllib.request.urlopen(url, timeout=45) as response, dest.open("xb") as out:
        require(response.url.startswith("https://"))
        shutil.copyfileobj(response, out)
    got = (
        base64.b64encode(hashlib.sha512(dest.read_bytes()).digest()).decode()
        if len(expected) > 64
        else digest(dest)
    )
    require(got == expected, "identity_mismatch")


def extract_binary(archive, name, target):
    with tarfile.open(archive) as tar:
        matches = [m for m in tar if m.isfile() and Path(m.name).name == name]
        require(len(matches) == 1)
        with tar.extractfile(matches[0]) as source, target.open("xb") as out:
            shutil.copyfileobj(source, out)
    target.chmod(0o700)


def bun(os_name, version):
    arch = "darwin-aarch64" if os_name == "ios" else "linux-x64"
    folder = HERE / ("bun-" + version)
    folder.mkdir()
    archive = folder / "tool.tgz"
    download(
        f"https://registry.npmjs.org/@oven/bun-{arch}/-/bun-{arch}-{version}.tgz",
        archive,
        BUN[arch, version],
    )
    extract_binary(archive, "bun", folder / "bun")
    (folder / "bunx").symlink_to("bun")
    return folder


def inside(root, rel):
    f = (root / rel).resolve()
    require(root.resolve() in f.parents, "source_mismatch")
    return f


SDK_LICENSE = "04014192ecec9cc6ad88bf0495cce9be4b8f715471cd514c2ee1e3f827b4583e"


def match_license(text, expected):
    # Ignore rendering whitespace, never differences in wording or multiple prompts.
    require(
        expected == SDK_LICENSE
        and text.count("License android-sdk-license:") == 1
        and text.count("Accept?") == 1,
        "license_required",
    )
    body = (
        text.split("License android-sdk-license:", 1)[1].split("Accept?", 1)[0].strip()
    )
    body = re.sub(r"\A-{4,}\s*|\s*-{4,}\Z", "", body)
    require(
        hashlib.sha256(re.sub(r"\s+", "", body).encode()).hexdigest() == expected,
        "license_required",
    )


def approved_inputs(answer, job):
    require(
        isinstance(answer, dict)
        and answer.get("sha") == job["sha"]
        and answer.get("repo") == job["profile"]["repo"]
        and job["os"] == "android"
        and answer.get("digest") == SDK_LICENSE
        and answer.get("answer") == "y"
        and time.time() < answer.get("until", 0) <= job["deadline"],
        "license_required",
    )


def verify_packages(packages):
    from urllib.parse import urlparse

    base = "https://dl.google.com/android/repository/"
    found = set()
    for tail in ["repository2-3.xml", "sys-img/google_apis/sys-img2-3.xml"]:
        with urllib.request.urlopen(base + tail, timeout=45) as r:
            require(urlparse(r.url).scheme == "https", "identity_mismatch")
            doc = ET.fromstring(r.read(8000000))
        terms = doc.find("license[@id='android-sdk-license']")
        require(
            terms is not None
            and hashlib.sha256(re.sub(r"\s+", "", terms.text).encode()).hexdigest()
            == SDK_LICENSE,
            "license_required",
        )
        for entry in doc.findall("remotePackage"):
            name = entry.get("path")
            if name in packages and entry.find("channelRef").get("ref") == "channel-0":
                require(
                    entry.find("uses-license").get("ref") == "android-sdk-license",
                    "license_required",
                )
                require(
                    all(
                        x.get("path") in packages
                        for x in entry.findall("dependencies/dependency")
                    ),
                    "license_required",
                )
                found.add(name)
    require(found == set(packages), "license_required")


IMAGE = "system-images;android-35;google_apis;x86_64"
BASE = Path("/opt/gmt")


def android_packages(ndk):
    require(re.fullmatch(r"\d{2}\.\d\.\d{7,8}", ndk), "identity_mismatch")
    return [
        "platform-tools",
        "emulator",
        "platforms;android-36",
        "build-tools;35.0.0",
        "build-tools;36.0.0",
        "cmake;3.22.1",
        "ndk;" + ndk,
        IMAGE,
    ]


def android_root(env):
    locations = [
        env.get("ANDROID_SDK_ROOT"),
        env.get("ANDROID_HOME"),
        Path.home() / "Android/Sdk",
        Path.home() / "android-sdk",
        "/opt/android-sdk",
        "/usr/local/lib/android/sdk",
    ]
    roots = [
        Path(s) for s in locations if s and Path(s).is_absolute() and Path(s).is_dir()
    ]
    require(roots, "sdk_missing")
    sdk = roots[0]
    license_file = sdk / "licenses/android-sdk-license"
    require(
        license_file.is_file()
        and not license_file.is_symlink()
        and bool(re.fullmatch(r"(?:\s*[0-9a-f]{40}\s*)+", license_file.read_text())),
        "license_required",
    )
    return sdk


def input_adapter(folder):
    # Apply original adapter code only to these reviewed upstream files in a disposable copy.
    i = folder / "packages/serve-emu/src/input.ts"
    u = folder / "packages/serve-emu/src/ui/app.tsx"
    require(
        digest(i) == "7e969494f3e784fefce3fce8e7c91e7314c2087431d81e6c718ad2ba16797ee1"
        and digest(u)
        == "cf115b757111d8e920f2454c6f3709feb4c6f2077f2d04348071b086f8816a7b",
        "identity_mismatch",
    )
    anchor = "  const len = bytes.length;"
    i.write_text(
        "// Modified for explicit Unicode paste in a temporary test VM.\n"
        + i.read_text().replace(
            anchor,
            """
  if (/[^\\x00-\\x7f]/.test(text)) {
    const message = Buffer.alloc(14 + bytes.length);
    message.writeUInt8(9, 0);
    message.writeUInt8(1, 9);
    message.writeUInt32BE(bytes.length, 10);
    message.set(bytes, 14);
    return message;
  }
"""
            + anchor,
        )
    )
    text = (
        u.read_text()
        .replace(
            "      const shortcutKeycode =",
            """
      if (e.code === 'KeyV' && (e.ctrlKey || e.metaKey)) return;
      const shortcutKeycode =""",
        )
        .replace(
            "    const onCompositionEnd =",
            """
    const explicitPaste = (event: ClipboardEvent) => {
      event.preventDefault();
      const value = event.clipboardData?.getData('text/plain');
      if (value) send({type:'text',text:value});
    };
    const onCompositionEnd =""",
        )
    )
    for method in ["add", "remove"]:
        before = f'proxy.{method}EventListener("compositionend", onCompositionEnd);'
        require(text.count(before) == 1)
        text = text.replace(
            before,
            before + f'\n    proxy.{method}EventListener("paste", explicitPaste);',
        )
    u.write_text("// Modified for explicit, user-initiated paste.\n" + text)


def jvm_init_script(directory):
    # Ephemeral networks share Central quotas. Scope the public mirror to the
    # large test dependencies and the main build, never plugins or app packaging.
    script = directory / "jvm.init.gradle"
    script.write_text("""gradle.projectsLoaded { current ->
    if (current.parent != null) return
    def mirror = 'https://maven-central.storage-download.googleapis.com/maven2'
    current.rootProject.allprojects { p ->
        p.repositories.maven {
            url = mirror
            content {
                includeGroup 'org.robolectric'
                includeModule 'com.facebook.react', 'react-android'
            }
        }
        p.tasks.withType(org.gradle.api.tasks.testing.Test).configureEach { task ->
            task.systemProperty 'robolectric.dependency.repo.url', mirror
        }
    }
}
""")
    return str(script)


def gradle_hints(message):
    # Keep paths, dependency coordinates, URLs and repository credentials private.
    # Gradle's "could not resolve all" also covers local variant selection.
    patterns = {
        "variant": rb"no matching variant|cannot choose between|ambiguous variants|no variants? of",
        "conflict": rb"version conflict|conflict between|cannot find a version|strictly |rejected by",
        "project": rb"could not resolve project|could not find project",
        "transform": rb"failed to transform|execution failed for [a-z0-9_.]{1,96}transform",
        "android_jar": rb"android[.]jar|mockablejar|android-classes",
        "metadata": rb"could not parse|inconsistent module metadata",
        "disk": rb"no space left|could not move temporary|could not create parent",
        "classpath": rb"failed to calculate the value|cannot query the value",
        "jdk": rb"toolchain|jdkimage|java installation|javac compiler|jlink",
        "duplicate": rb"multiple files|duplicate entry|multiple artifacts",
        "sdk": rb"package[.]xml|sdk directory|android sdk|platforms/android-",
        "resource": rb"android resource linking|aapt2",
        "instrumentation": rb"instrumented|instrumentation",
        "native": rb"nativeruntime|sqlite4java",
        "network": rb"could not (?:get|head) .https?://|could not (?:download|retrieve)"
                   rb"|unknownhostexception|connection reset|connection refused",
        "tls": rb"pkix path|sslhandshake|certificate_unknown",
        "repo_denied": rb"status code 40[13]",
        "repo_throttled": rb"status code 429|too many requests",
        "repo_unavailable": rb"status code 5[0-9][0-9]",
        "maven_central": rb"repo[.]maven[.]apache[.]org|repo1[.]maven[.]org",
        "maven_mirror": rb"maven-central[.]storage-download[.]googleapis[.]com",
        "google_maven": rb"dl[.]google[.]com|maven[.]google[.]com",
        "jitpack": rb"jitpack[.]io",
        "robolectric": rb"robolectric|android-all",
        "androidx": rb"androidx[./]",
        "react_native": rb"react-android|expo-modules-core|com[.]facebook[.]react",
        "kotlin": rb"org[.]jetbrains[.]kotlin|kotlin-stdlib",
        "runtime": rb"runtimeclasspath",
        "compile": rb"compileclasspath",
    }
    return [name for name, pattern in patterns.items() if re.search(pattern, message)]


def junit(paths, failed=None):
    totals = dict(tests=0, errors=0, failures=0, skipped=0)
    for p in paths:
        require(not p.is_symlink() and p.stat().st_size < 16000000)
        data = p.read_bytes()
        require(b"<!DOCTYPE" not in data.upper() and b"\0" not in data)
        root = ET.fromstring(data)
        require(root.tag in ("testsuite", "testsuites"))
        for k in totals:
            n = int(root.get(k, "0"))
            require(0 <= n < 10000000)
            totals[k] += n
        for case in root.iter("testcase"):
            if failed is None or len(failed) >= 20:
                break
            name = case.get("name", "")
            if name and (
                case.find("failure") is not None or case.find("error") is not None
            ):
                failed.add(hashlib.sha256(name.lower().encode()).hexdigest())
    return totals


CORE_TOTALS = ("tests", "errors", "failures", "skipped")
CORE_SKIPS = ("skip_input_unset", "skip_data_unavailable", "skip_other")


def core_report(result):
    # unittest counts skipped methods in testsRun. Never publish names or reason strings.
    report = {
        "tests": result.testsRun,
        "errors": len(result.errors),
        "failures": len(result.failures) + len(result.unexpectedSuccesses),
        "skipped": len(result.skipped),
    }
    report.update(dict.fromkeys(CORE_SKIPS, 0))
    for _, reason in result.skipped:
        text = str(reason).lower()
        if "not set" in text or "unset" in text:
            report["skip_input_unset"] += 1
        elif "not materialized" in text or "unavailable" in text:
            report["skip_data_unavailable"] += 1
        else:
            report["skip_other"] += 1
    return report


def run_core_tests(folder):
    import unittest

    # Preserve the project imports available to python -m unittest discover.
    sys.path.insert(0, str(Path.cwd()))
    suite = unittest.defaultTestLoader.discover(folder, pattern="test_*.py")
    result = unittest.TextTestRunner().run(suite)
    with (HERE / "core-summary.json").open("x") as file:
        json.dump(core_report(result), file)
    return 0 if result.wasSuccessful() else 1


def terminate(proc):
    if proc.poll() is None:
        try:
            os.killpg(proc.pid, signal.SIGTERM)
            proc.wait(4)
        except subprocess.TimeoutExpired:
            os.killpg(proc.pid, signal.SIGKILL)
            proc.wait()
        except ProcessLookupError:
            pass


class Check:
    def __init__(self, request):
        self.job = request
        self.profile = request["profile"]
        self.os = request["os"]
        self.expo = self.profile["kind"] == "expo"
        self.suite = request["suite"]
        self.device = None
        self.root = HERE / "checkout"
        self.children = []
        self.env = {
            k: v
            for k, v in os.environ.items()
            if k
            in {
                "PATH",
                "HOME",
                "LANG",
                "TMPDIR",
                "SHELL",
                "USER",
                "JAVA_HOME",
                "ANDROID_HOME",
                "ANDROID_SDK_ROOT",
                "DEVELOPER_DIR",
                "LC_ALL",
                "LOGNAME",
                "XDG_RUNTIME_DIR",
                "DISPLAY",
            }
        }
        self.env.update(
            {
                "CI": "1",
                "GIT_TERMINAL_PROMPT": "0",
                "GIT_LFS_SKIP_SMUDGE": "1",
                "EXPO_NO_TELEMETRY": "1",
                "PYTHONDONTWRITEBYTECODE": "1",
                "COCOAPODS_DISABLE_STATS": "true",
            }
        )
        self.env["PATH"] = "/opt/homebrew/bin:/usr/local/bin:" + self.env.get(
            "PATH", "/usr/bin:/bin"
        )

    def emit(self, step, code="ok", rc=0, seconds=0, **data):
        print(
            "GMT1",
            self.job["id"],
            json.dumps(
                dict(step=step, code=code, rc=rc, seconds=round(seconds, 2), **data),
                separators=(",", ":"),
            ),
            flush=True,
        )

    def run(
        self,
        step,
        *args,
        cwd=None,
        timeout=900,
        env=None,
        capture=False,
        spawn=False,
        quiet=False,
    ):
        t = time.monotonic()
        if not quiet and not spawn:
            self.emit("begin_" + step)
        with tempfile.TemporaryFile() as log:
            proc = subprocess.Popen(
                args,
                cwd=cwd or self.root,
                env=env or self.env,
                stdin=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL if capture else subprocess.STDOUT,
                stdout=subprocess.DEVNULL if spawn else log,
                start_new_session=True,
            )
            self.children.append(proc)
            if spawn:
                self.emit(step, pid=proc.pid)
                return proc
            try:
                rc = proc.wait(
                    timeout=min(timeout, max(1, self.job["deadline"] - time.time()))
                )
            except BaseException as exc:
                # The worker alarm and SIGTERM raise Blocked inside wait(). Kill
                # the isolated group before reaping its leader, even if descendants
                # ignore TERM. A reaped leader's process ID may have been reused.
                if proc.returncode is None:
                    try:
                        os.killpg(proc.pid, signal.SIGKILL)
                    except ProcessLookupError:
                        pass
                    proc.wait()
                self.children.remove(proc)
                if isinstance(exc, subprocess.TimeoutExpired) or (
                    isinstance(exc, Blocked) and str(exc) == "timeout"
                ):
                    self.emit(step, "timeout", 124, time.monotonic() - t)
                    raise Blocked("timeout") from exc
                raise
            self.children.remove(proc)
            if not quiet or rc:
                self.emit(step, "ok" if not rc else "failed", rc, time.monotonic() - t)
            if rc != 0 and not capture:
                log.seek(max(0, log.tell() - 1000000))
                message = log.read().lower()
                hints = {
                    "git_lfs": b"git-lfs",
                    "missing_file": b"the file doesn",
                    "sim_launch": b"failed to launch",
                    "sim_boot": b"unable to boot",
                    "sim_connect": b"failed to establish communication",
                    "sim_timeout": b"early unexpected exit",
                    "test_runner": b"test runner",
                    "test_host": b"test host",
                    "test_crash": b"crashed",
                    "bundle_load": b"failed to load",
                    "test_start": b"testing started",
                    "xctest_case": b"test case '-[",
                    "test_install": b"failed to install",
                    "gradle_resolve": b"could not find",
                    "no_activity": b"activity class",
                    "gradle_compile": b"compilation failed",
                    "unsupported_jdk": b"unsupported class file",
                    "corrupt_download": b"checksum",
                    "wrong_version": b"incompatible version",
                    "storage_assert": b"private payload tracked",
                    "data_digest": b"resource object changed",
                    "assertion": b"assertionerror",
                    "python_syntax": b"syntaxerror",
                    "attribute": b"attributeerror",
                    "changed_input": b"imported source changed",
                    "test_failure": b"tests failed",
                    "exit_oom": b"heap limit",
                    "image_missing": b"system image",
                    "bad_sdk": b"failed to find target",
                    "android_version": b"requires android gradle plugin",
                    "package_missing": b"failed to install the following",
                    "avd_input": b"custom hardware profile",
                    "timeout": b"timed out",
                    "missing_lib": b"error while loading shared libraries",
                    "pod_conflict": b"compatible versions for pod",
                    "repository_access": b"authentication failed",
                    "compiler": b"compile failed",
                    "swift_compile": b"swiftcompile",
                    "linker": b"linker command failed",
                    "simulator_unavailable": b"unable to find a destination",
                    "missing_runtime": b"runtime is unavailable",
                    "script_phase": b"phasescriptexecution failed",
                    "dependency": b"could not resolve all",
                    "gradle_daemon": b"daemon disappeared",
                    "missing_path": b"no such file",
                    "license_prompt": b"license agreement",
                    "storage": b"no space left",
                    "permission": b"permission denied",
                    "unsupported_version": b"unsupported version",
                    "provisioning": b"provisioning profile",
                    "tool_missing": b"command not found",
                    "missing_import": b"no module named",
                    "missing_module": b"cannot find module",
                    "unsupported_format": b"invalid source release",
                    "memory": b"outofmemoryerror",
                    "duplicate": b"duplicate class",
                }
                if self.os == "android" and step in ("build", "android_tests", "jvm"):
                    for name in gradle_hints(message):
                        self.emit("hint_" + name, "failed", rc)
                elif b"could not resolve" in message:
                    self.emit("hint_network", "failed", rc)
                if step == "check_migration":
                    frames = re.findall(rb'check_migration[.]py", line (\d+)', message)
                    if frames:
                        self.emit(
                            "assertion_line_" + frames[-1].decode()[:5], "failed", rc
                        )
                if step == "xctest":
                    for case in set(
                        re.findall(
                            rb"test case '-\[[^\]]+ (test[a-z0-9_]+)\]' failed", message
                        )
                    ):
                        self.emit(
                            "failed_case",
                            "failed",
                            rc,
                            digest=hashlib.sha256(case).hexdigest(),
                        )
                for key, value in hints.items():
                    if value in message:
                        self.emit("hint_" + key, "failed", rc)
            require(rc == 0)
            if step in ("jest", "xctest"):
                log.seek(max(0, log.tell() - 100000))
                output = log.read().decode("utf8", "replace")
                pattern = {
                    "jest": r"Tests:\s+[^\n]*?([0-9]+) total",
                    "xctest": r"Executed ([0-9]+) tests?,? with",
                }[step]
                counts = re.findall(pattern, output)
                if counts:
                    count = max(map(int, counts))
                    self.emit(step + "_summary", tests=count)
                    require(count > 0)
            if capture:
                log.seek(0)
                return log.read(4000000).decode("utf8", "replace").strip()

    def get(self, *args, **kw):
        return self.run("inspect", *args, capture=True, quiet=True, timeout=45, **kw)

    def source(self):
        wanted = self.job["sha"]
        require(re.fullmatch("[a-f0-9]{40}", wanted), "source_mismatch")
        repo = self.profile["repo"].split("/")[-1]
        candidates = [
            Path.cwd(),
            Path.cwd() / repo,
            Path.cwd() / "repos" / repo,
            Path("/agent/repos") / repo,
            Path.home() / "agent/repos" / repo,
        ]
        found = next((p for p in candidates if (p / ".git").exists()), None)
        require(found, "source_mismatch")
        require(
            self.get("git", "rev-parse", "HEAD", cwd=found) == wanted
            and not self.get("git", "status", "--porcelain", cwd=found),
            "source_mismatch",
        )
        self.run(
            "isolate",
            "git",
            "clone",
            "--local",
            "--no-hardlinks",
            "--no-checkout",
            str(found),
            str(self.root),
            cwd=HERE,
        )
        self.emit("lfs_checkout_skipped")
        self.run(
            "detach",
            "git",
            "-c",
            "core.hooksPath=/dev/null",
            "checkout",
            "--detach",
            wanted,
        )
        self.run("remove_origin", "git", "remote", "remove", "origin")
        overlay = self.job.get("workspace")
        if overlay:
            self.emit("workspace_base", sha=wanted)
            if overlay["bytes"]:
                self.receive_workspace(overlay)
        if self.suite in ("checks", "regression") and not self.expo:
            self.local_objects(found)
        self.verify()
        if overlay:
            self.emit("workspace_tree", sha=overlay["tree"], digest=overlay["digest"])
        self.emit("source", sha=wanted)

    def receive_workspace(self, overlay):
        require(0 < overlay["bytes"] <= 64 * 1024 * 1024, "source_mismatch")
        self.relay_tools()
        relay = self.open_relay(receive=True)
        patch = HERE / "workspace.patch"
        try:
            require(relay.wait(timeout=930) == 0, "not_ready")
            require(
                patch.is_file()
                and not patch.is_symlink()
                and patch.stat().st_size == overlay["bytes"]
                and digest(patch) == overlay["digest"],
                "source_mismatch",
            )
            self.run(
                "workspace_apply",
                "git",
                "-c",
                "core.hooksPath=/dev/null",
                "apply",
                "--index",
                "--binary",
                "--whitespace=nowarn",
                str(patch),
            )
        finally:
            patch.unlink(missing_ok=True)

    def local_objects(self, source):
        # Only reuse tracked content already materialized by the provider.
        files = self.get("git", "ls-files", "-z").split("\0")
        missing = False
        found = False
        for relative in files:
            if not relative:
                continue
            pointer = self.root / relative
            if (
                pointer.is_symlink()
                or not pointer.is_file()
                or not (100 <= pointer.stat().st_size <= 190)
            ):
                continue
            match = re.fullmatch(
                rb"version https://git-lfs.github.com/spec/v1\noid sha256:([a-f0-9]{64})\nsize ([0-9]+)\n?",
                pointer.read_bytes(),
            )
            if not match:
                continue
            found = True
            expected = match[1].decode()
            original = inside(source, relative)
            if (
                not original.is_file()
                or original.stat().st_size != int(match[2])
                or digest(original) != expected
            ):
                missing = True
                continue
            shutil.copyfile(original, pointer)
            require(digest(pointer) == expected, "identity_mismatch")
            self.emit("lfs_reused")
        if missing:
            self.emit("lfs_unavailable")
        elif found:
            self.emit("lfs_verified")

    def verify(self):
        require(
            self.get("git", "rev-parse", "HEAD") == self.job["sha"]
            and not self.get("git", "remote"),
            "source_mismatch",
        )
        overlay = self.job.get("workspace")
        if not overlay:
            require(not self.get("git", "status", "--porcelain"), "source_mismatch")
            return
        # Only the approved staged delta may differ from the provider's HEAD.
        require(
            self.get("git", "write-tree") == overlay["tree"]
            and not self.get("git", "ls-files", "--others", "--exclude-standard", "-z"),
            "source_mismatch",
        )
        self.get("git", "diff", "--no-ext-diff", "--quiet", "--")

    def prepare(self):
        if self.expo:
            b = bun(self.os, "1.3.7")
            if self.os == "android":
                archive = b / "node.tgz"
                download(
                    "https://registry.npmjs.org/node-linux-x64/-/node-linux-x64-24.22.1.tgz",
                    archive,
                    "ogMoFZRQLCX7VpzQAtfs7q0DVFa7D79LKhmttHZNGJrz0Yp5/LtU0MISM7gvThSo6AbVelac9uVu9Jfm1464ow==",
                )
                extract_binary(archive, "node", b / "node")
            self.env["PATH"] = str(b) + ":" + self.env["PATH"]
            require(shutil.which("bunx", path=self.env["PATH"]), "missing_tool")
            self.run("dependencies", "bun", "install", "--frozen-lockfile")
        if self.suite == "regression":
            failed = False
            for suite in (
                ["checks", "types", "sqlite", "jest"]
                if self.expo
                else ["checks", "core"]
            ):
                self.suite = suite
                try:
                    self.project_tests()
                except Blocked as e:
                    if str(e) != "failed":
                        raise
                    failed = True
            self.suite = "regression"
            require(not failed)
        else:
            self.project_tests()

    def core_tests(self, core):
        path = HERE / "core-summary.json"
        try:
            self.run(
                "native_core",
                sys.executable,
                "-I",
                "-B",
                str(HERE / "cloud.py"),
                "--native-core",
                str(core),
            )
        finally:
            # Keep partial totals on test failures without masking a nonzero exit.
            try:
                require(
                    not path.is_symlink()
                    and path.is_file()
                    and path.stat().st_size < 1024
                )
                report = json.loads(path.read_bytes())
                require(
                    isinstance(report, dict)
                    and set(report) == set(CORE_TOTALS + CORE_SKIPS)
                )
                require(
                    all(type(n) is int and 0 <= n < 10000000 for n in report.values())
                )
                require(sum(report[k] for k in CORE_SKIPS) == report["skipped"])
            except (Blocked, ValueError, OSError, RecursionError):
                report = None
                self.emit("summary_unavailable")
            if report is not None:
                self.emit("native_core_summary", **{k: report[k] for k in CORE_TOTALS})
                for key in CORE_SKIPS:
                    if report[key]:
                        self.emit(key, skipped=report[key])
        require(
            report
            and report["tests"] > 0
            and not report["errors"]
            and not report["failures"]
        )

    def project_tests(self):
        if self.suite in ("core", "full") and not self.expo:
            core = inside(
                self.root, str(Path(self.profile["ios"]["dir"]).parent / "native-core")
            )
            if self.suite == "core" or core.is_dir():
                self.core_tests(core)
            else:
                self.emit("native_core_absent")
        if self.suite == "checks" and self.expo:
            self.run("check_docs", "bun", "run", "docs:check")
        if self.suite == "checks" and not self.expo:
            for step in ["check_docs", "check_migration"]:
                self.run(
                    step, "python3", str(inside(self.root, "tools/" + step + ".py"))
                )
        if self.expo:
            if self.suite in ("types", "full"):
                self.run("types_base", "bun", "x", "tsc", "--noEmit")
                self.run(
                    "types",
                    "bun",
                    "x",
                    "tsc",
                    "--noEmit",
                    "-p",
                    f"tsconfig.{self.os}.json",
                )
            if self.suite in ("sqlite", "full"):
                self.run("sqlite", "bun", "run", "test:sqlite")
            if self.suite in ("jest", "full"):
                report = HERE / "jest-results.json"
                try:
                    self.run(
                        "jest",
                        "bunx",
                        "jest",
                        "--runInBand",
                        "--json",
                        "--outputFile",
                        str(report),
                        timeout=1800,
                    )
                finally:
                    if (
                        report.is_file()
                        and not report.is_symlink()
                        and report.stat().st_size < 80000000
                    ):
                        results = json.loads(report.read_text())
                        self.emit(
                            "jest_report",
                            tests=results["numTotalTests"],
                            failures=results["numFailedTests"],
                            skipped=results["numPendingTests"],
                        )
                        failed = [
                            r for r in results["testResults"] if r["status"] == "failed"
                        ]
                        for item in failed[:15]:
                            name = Path(item["name"]).resolve()
                            if self.root in name.parents:
                                self.emit(
                                    "failed_suite",
                                    "failed",
                                    1,
                                    digest=hashlib.sha256(
                                        str(name.relative_to(self.root)).encode()
                                    ).hexdigest(),
                                )
                            for mod in re.findall(
                                r"Cannot find module ['\"]([^'\"]+)['\"]",
                                item.get("message") or "",
                            )[:2]:
                                self.emit(
                                    "missing_dependency",
                                    "failed",
                                    1,
                                    digest=hashlib.sha256(mod.encode()).hexdigest(),
                                )
            if self.suite in ("smoke", "tests", "full"):
                test = self.root / "__tests__/config/platform-resolution.test.ts"
                if test.is_file():
                    self.run(
                        "platform",
                        "node",
                        "node_modules/jest/bin/jest.js",
                        str(test),
                        "--preset",
                        "jest-expo/" + self.os,
                        "--runInBand",
                        "--ci",
                    )
                else:
                    self.emit("platform_test_absent")

    def provision(self, packages, answer, *, image=False):
        if image:
            require(HERE == BASE and answer is None, "identity_mismatch")
        else:
            approved_inputs(answer, self.job)
        verify_packages(packages + ["cmdline-tools;latest"])
        self.emit("stable_manifest")
        sdk = HERE / "sdk"
        sdk.mkdir()
        cli = HERE / "command-tools.zip"
        download(
            "https://dl.google.com/android/repository/commandlinetools-linux-17093898_latest.zip",
            cli,
            "c71a5ad028f8cd0ed744b0876beb0007f93d082a7ba3e215685bb2b6420da9d3",
        )
        self.run("command_tools", "unzip", "-q", str(cli), "-d", str(HERE), cwd=HERE)
        cli.unlink()
        (sdk / "cmdline-tools").mkdir()
        (HERE / "cmdline-tools").rename(sdk / "cmdline-tools/latest")
        java = Path("/usr/lib/jvm/java-17-openjdk-amd64")
        if not java.is_dir():
            java = HERE / "jdk"
            java.mkdir()
            archive = HERE / "jdk.tar.gz"
            download(
                "https://github.com/adoptium/temurin17-binaries/releases/download/jdk-17.0.21.1%2B2/OpenJDK17U-jdk_x64_linux_hotspot_17.0.21.1_2.tar.gz",
                archive,
                "0b0ac5eab6db6abaec68c9913bcddb31321e5da411c45073d520d9c125e6f7b4",
            )
            self.run(
                "jdk",
                "tar",
                "-xzf",
                str(archive),
                "--strip-components=1",
                "-C",
                str(java),
                cwd=HERE,
            )
            archive.unlink()
        self.env.update(
            JAVA_HOME=str(java), ANDROID_HOME=str(sdk), ANDROID_SDK_ROOT=str(sdk)
        )
        manager = sdk / "cmdline-tools/latest/bin/sdkmanager"
        args = [
            str(manager),
            "--sdk_root=" + str(sdk),
            "--channel=0",
            "--install",
            *packages,
        ]
        self.emit("begin_sdk_packages")
        started = time.monotonic()
        proc = subprocess.Popen(
            args,
            cwd=HERE,
            env=self.env,
            stdin=subprocess.DEVNULL if image else subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            start_new_session=True,
        )
        self.children.append(proc)
        received = b""
        delivered = False
        try:
            while chunk := proc.stdout.read1(32768):
                if delivered:
                    if b"Accept?" in chunk:
                        raise Blocked("license_required")
                    continue
                received += chunk
                require(len(received) < 2000000, "license_required")
                if b"Accept?" in received:
                    match_license(
                        received.decode("utf-8", "strict"),
                        SDK_LICENSE if image else answer["digest"],
                    )
                    if image:
                        raise ImageNeedsInput
                    approved_inputs(answer, self.job)
                    proc.stdin.write(answer["answer"].encode("ascii") + b"\n")
                    proc.stdin.close()
                    delivered = True
                    self.emit("response_delivered")
            rc = proc.wait(timeout=30)
            self.emit(
                "sdk_packages", "failed" if rc else "ok", rc, time.monotonic() - started
            )
            if not delivered:
                self.emit("sdk_no_prompt")
                if not image:
                    approved_inputs(answer, self.job)
                message = received.lower()
                if b"not accepted" in message or b"accept the license" in message:
                    if image and b"license" in message:
                        raise ImageNeedsInput
                    raise Blocked("license_required")
            require(rc == 0, "sdk_missing")
        finally:
            terminate(proc)
        if not image:
            approved_inputs(answer, self.job)
        self.verify_sdk(sdk, packages)
        return sdk

    def verify_sdk(self, sdk, packages):
        self.emit("verify_installed_metadata")
        for name in packages:
            meta = sdk / name.replace(";", "/") / "package.xml"
            require(meta.is_file() and not meta.is_symlink(), "sdk_missing")
            doc = ET.parse(meta)
            pkg = doc.find(".//{*}localPackage")
            require(pkg is not None and pkg.get("path") == name, "identity_mismatch")
            self.emit("check_package", digest=hashlib.sha256(name.encode()).hexdigest())
            licenses = pkg.findall("{*}uses-license")
            require(
                licenses
                and all(x.get("ref") == "android-sdk-license" for x in licenses),
                "license_required",
            )
            for entry in doc.findall(".//{*}license"):
                if (
                    entry.get("id") == "android-sdk-license"
                    and entry.text
                    and entry.text.strip()
                ):
                    actual = hashlib.sha256(
                        re.sub(r"\s+", "", entry.text).encode()
                    ).hexdigest()
                    if actual != SDK_LICENSE:
                        self.emit(
                            "different_license", "license_required", 1, digest=actual
                        )
                        raise Blocked("license_required")
        for tool in ("cmdline-tools/latest/bin/sdkmanager", "cmdline-tools/latest/bin/avdmanager",
                     "platform-tools/adb", "emulator/emulator"):
            require(os.access(sdk / tool, os.X_OK), "sdk_missing")
        self.emit("verified_sdk")

    def prepare_sdk(self, packages):
        answer = self.job.pop("sdkInput", None)
        self.managed_sdk = answer is not None
        if answer is None:
            require(not self.job.get("androidImage"), "license_required")
            return android_root(self.env)
        approved_inputs(answer, self.job)
        if self.job.get("androidImage"):
            marker = BASE / "instance"
            if marker.is_file():
                require(not marker.is_symlink() and marker.stat().st_size == 32, "identity_mismatch")
                verify_packages(packages + ["cmdline-tools;latest"])
                self.emit("stable_manifest")
                try:
                    self.verify_sdk(BASE / "sdk", packages)
                except Blocked as exc:
                    if str(exc) != "sdk_missing":
                        raise
                else:
                    self.emit("sdk_image", digest=digest(marker))
                    return BASE / "sdk"
            self.emit("sdk_image_unavailable")
        sdk = self.provision(packages, answer)
        self.emit("sdk_fresh")
        return sdk

    def android_setup(self):
        ndk = self.profile["android"]["ndk"]
        packages = android_packages(ndk)
        image = IMAGE
        sdk = self.sdk
        self.env.update(
            ANDROID_HOME=str(sdk),
            ANDROID_SDK_ROOT=str(sdk),
            ANDROID_AVD_HOME=str(HERE / "avd"),
            ANDROID_SERIAL="emulator-5554",
            GRADLE_USER_HOME=str(HERE / "gradle"),
            GRADLE_OPTS="-Dorg.gradle.daemon=false",
        )
        (HERE / "avd").mkdir()
        (HERE / "gradle").mkdir()
        (HERE / "gradle/gradle.properties").write_text(
            "android.builder.sdkDownload=false\norg.gradle.daemon=false\n"
        )
        jdk = Path("/usr/lib/jvm/java-17-openjdk-amd64")
        if jdk.is_dir():
            self.env["JAVA_HOME"] = str(jdk)
        java = Path(self.env.get("JAVA_HOME", "/nonexistent"))
        require(
            (java / "release").exists()
            and 'JAVA_VERSION="17.' in (java / "release").read_text(),
            "missing_tool",
        )
        cli = sdk / "cmdline-tools/latest/bin"
        self.env["PATH"] = ":".join(
            map(
                str,
                [
                    java / "bin",
                    sdk / "platform-tools",
                    sdk / "emulator",
                    cli,
                    self.env["PATH"],
                ],
            )
        )
        missing = [
            p
            for p in packages
            if not (sdk / p.replace(";", "/") / "package.xml").is_file()
        ]
        if missing:
            # Do not silently repair a verified installation which changed while
            # project dependencies or core tests ran.
            require(not self.managed_sdk, "sdk_missing")
            require((cli / "sdkmanager").is_file(), "sdk_missing")
            # EOF on stdin. Never supply an affirmative answer to any agreement.
            self.run(
                "sdk_packages",
                str(cli / "sdkmanager"),
                "--sdk_root=" + str(sdk),
                *missing,
                timeout=600,
            )
            require(
                all(
                    (sdk / p.replace(";", "/") / "package.xml").is_file()
                    for p in missing
                ),
                "license_required",
            )
        self.run("acceleration", "emulator", "-accel-check")
        self.run(
            "avd",
            "avdmanager",
            "create",
            "avd",
            "-n",
            "MobileCheck",
            "-k",
            image,
            "-d",
            "pixel_6",
        )
        self.device = "emulator-5554"
        self.run(
            "emulator",
            "emulator",
            "-avd",
            "MobileCheck",
            "-port",
            "5554",
            "-no-window",
            "-no-audio",
            "-no-boot-anim",
            "-gpu",
            "swiftshader_indirect",
            "-accel",
            "on",
            "-no-snapshot",
            spawn=True,
        )
        self.adb = ["adb", "-s", self.device]
        self.run("wait_device", *self.adb, "wait-for-device", timeout=150)
        for _ in range(100):
            if self.get(*self.adb, "shell", "getprop", "sys.boot_completed") == "1":
                break
            time.sleep(2)
        else:
            raise Blocked("device_missing")
        abi = self.get(*self.adb, "shell", "getprop", "ro.product.cpu.abi")
        require(abi == "x86_64", "unsupported_host")
        self.emit("device", device=self.device, abi=abi)
        return abi

    def gradle_timeout(self, step):
        # Cold Gradle homes and nested emulation can exhaust the old phase
        # limits on shared hosts. run() still clamps each wait to the same
        # absolute job deadline. Never grant extra time to an interactive job.
        if (
            self.os == "android"
            and self.job.get("androidManaged")
            and self.job.get("preview") == "batch"
            and step in ("build", "android_tests")
        ):
            return 40 * 60
        return 1500 if step == "build" else 900

    def gradle_tests(self, step, *args, cwd=None):
        result = None
        try:
            self.run(step, *args, cwd=cwd, timeout=self.gradle_timeout(step))
        finally:
            failed = set()
            try:
                paths = {
                    p
                    for prefix in ("modules", "config", self.profile["android"]["dir"])
                    for p in (self.root / prefix).rglob("TEST-*.xml")
                    if "build" in p.parts
                    and "node_modules" not in p.parts
                    and ("test-results" in p.parts or "androidTest-results" in p.parts)
                }
                require(paths and len(paths) <= 4096)
                require(all(self.root.resolve() in p.resolve().parents for p in paths))
                result = junit(paths, failed)
            except (Blocked, ET.ParseError, OSError, ValueError):
                self.emit("summary_unavailable")
            if result is not None:
                self.emit("junit", **result)
                for name in sorted(failed):
                    self.emit("failed_case", "failed", 1, digest=name)
        require(
            result
            and result["tests"] > result["skipped"]
            and not result["failures"]
            and not result["errors"]
            and not failed
        )

    def android(self):
        a = self.profile["android"]
        abi = self.android_setup()
        folder = inside(self.root, a["dir"])
        flags = [
            "-PreactNativeArchitectures=" + abi,
            "--max-workers=2",
            "-Pandroid.builder.sdkDownload=false",
        ]
        gradle = [
            "./gradlew",
            "--no-daemon",
            "--max-workers=2",
            "-Pandroid.builder.sdkDownload=false",
        ]
        if a["channelScript"]:
            runner = ["node", str(inside(self.root, a["channelScript"])), "google-play"]
            self.run("build", *runner, "build", *flags, timeout=self.gradle_timeout("build"))
            if self.suite in ("tests", "full"):
                require(a["tasks"])
                self.gradle_tests(
                    "jvm", *runner, "versions", *a["tasks"], *flags, "--continue", "--console=plain",
                    "--init-script", jvm_init_script(HERE),
                )
        else:
            self.run(
                "build",
                *gradle,
                ":app:assembleDebug",
                *flags[:1],
                cwd=folder,
                timeout=self.gradle_timeout("build"),
            )
            if self.suite in ("tests", "full"):
                self.gradle_tests(
                    "android_tests",
                    *gradle,
                    *(a["tasks"] or [":app:connectedDebugAndroidTest"]),
                    cwd=folder,
                )
        apk = inside(folder, a["apk"])
        require(
            "debug" in str(apk.relative_to(folder)).lower() and apk.is_file(),
            "identity_mismatch",
        )
        app = self.profile["app"]
        expected = digest(apk)
        self.emit("package", digest=expected)
        self.run("install", *self.adb, "install", "-r", str(apk))
        line = self.get(*self.adb, "shell", "pm", "path", app)
        require(
            re.fullmatch(r"package:/data/app/[a-zA-Z0-9._~+/=-]+/base\.apk", line),
            "identity_mismatch",
        )
        actual = self.get(*self.adb, "shell", "sha256sum", line[8:]).split()[0]
        require(expected == actual, "identity_mismatch")
        self.emit("installed", digest=actual)
        if self.expo:
            self.metro()
            self.run(
                "reverse", *self.adb, "reverse", "--no-rebind", "tcp:8081", "tcp:8081"
            )
        self.run(
            "launch",
            *self.adb,
            "shell",
            "am",
            "start",
            "-W",
            "-n",
            app + "/.MainActivity",
        )
        if self.expo:
            self.run(
                "open_bundle",
                *self.adb,
                "shell",
                "am",
                "start",
                "-W",
                "-a",
                "android.intent.action.VIEW",
                "-d",
                self.dev_url(),
                app,
            )
        pid = self.get(*self.adb, "shell", "pidof", app)
        require(pid.isdecimal(), "identity_mismatch")
        self.emit("app", pid=int(pid))

    def ios(self):
        spec = self.profile["ios"]
        ios = inside(self.root, spec["dir"])
        project = inside(ios, spec["project"])
        if self.expo:
            lock = ios / "Podfile.lock"
            saved = lock.read_bytes()
            self.run("pods", "pod", "install", cwd=ios, timeout=900)
            if lock.read_bytes() != saved:
                require(
                    re.sub(rb"(?m)^COCOAPODS: [0-9.]+$", b"", saved)
                    == re.sub(rb"(?m)^COCOAPODS: [0-9.]+$", b"", lock.read_bytes()),
                    "source_mismatch",
                )
                self.emit("pod_metadata_changed")
        sim = ["xcrun", "simctl"]
        devices = json.loads(self.get(*sim, "list", "devices", "available", "-j"))[
            "devices"
        ]
        candidates = [
            d
            for k in sorted(devices, reverse=True)
            if ".iOS-" in k
            for d in devices[k]
            if d["name"].startswith("iPhone") and d["state"] == "Shutdown"
        ]
        require(candidates, "device_missing")
        self.device = candidates[0]["udid"]
        require(re.fullmatch("[a-fA-F0-9-]{36}", self.device), "device_missing")
        self.run("boot", *sim, "bootstatus", self.device, "-b", timeout=240)
        self.emit("device", device=self.device)
        derived = HERE / "derived"
        cmd = [
            "xcodebuild",
            "-workspace" if project.suffix == ".xcworkspace" else "-project",
            str(project),
            "-scheme",
            spec["scheme"],
            "-configuration",
            "Debug",
            "-derivedDataPath",
            str(derived),
            "-destination",
            "platform=iOS Simulator,id=" + self.device,
        ]
        self.run(
            "build", *cmd, "CODE_SIGNING_ALLOWED=NO", "build", cwd=ios, timeout=1800
        )
        if not self.expo and self.suite in ("tests", "full"):
            bundle = HERE / "test.xcresult"
            try:
                self.run(
                    "xctest",
                    *cmd,
                    "-parallel-testing-enabled",
                    "NO",
                    "-resultBundlePath",
                    str(bundle),
                    "test",
                    cwd=ios,
                    timeout=1500,
                )
            finally:
                if bundle.is_dir():
                    try:
                        data = json.loads(
                            self.get(
                                "xcrun",
                                "xcresulttool",
                                "get",
                                "test-results",
                                "summary",
                                "--path",
                                str(bundle),
                            )
                        )
                        self.emit(
                            "test_totals",
                            tests=int(data["totalTestCount"]),
                            failures=int(data["failedTests"]),
                            skipped=int(data["skippedTests"]),
                        )
                    except (KeyError, ValueError, Blocked):
                        self.emit("summary_unavailable")

        if self.expo:
            lock.write_bytes(saved)
        app = self.profile["app"]
        products = derived / "Build/Products/Debug-iphonesimulator"
        matches = []
        for item in products.glob("*.app"):
            info = plistlib.loads((item / "Info.plist").read_bytes())
            if info.get("CFBundleIdentifier") == app:
                matches.append((item, info["CFBundleExecutable"]))
        require(len(matches) == 1, "identity_mismatch")
        package, binary = matches[0]
        h = digest(inside(package, binary))
        self.emit("package", digest=h)
        self.run("install", *sim, "install", self.device, str(package), timeout=240)
        installed = Path(self.get(*sim, "get_app_container", self.device, app, "app"))
        require(digest(inside(installed, binary)) == h, "identity_mismatch")
        self.emit("installed", digest=h)
        if self.expo:
            self.metro()
        launch = self.run("launch", *sim, "launch", self.device, app, capture=True)
        require(
            launch.startswith(app + ": ") and launch.split()[-1].isdecimal(),
            "identity_mismatch",
        )
        self.emit("app", pid=int(launch.split()[-1]))
        if self.expo:
            self.run("open_bundle", *sim, "openurl", self.device, self.dev_url())

    def dev_url(self):
        return (
            self.profile["linkScheme"]
            + "://expo-development-client/?url=http%3A%2F%2F127.0.0.1%3A8081"
        )

    def metro(self):
        env = dict(self.env)
        env.pop("CI", None)
        env["NODE_OPTIONS"] = "--require=" + str(HERE / "metro.cjs")
        wrapper = self.profile["android"]["channelScript"]
        cmd = (
            ["node", wrapper, "google-play", "start"]
            if self.os == "android" and wrapper
            else ["bun", "x", "expo", "start", "--dev-client"]
        )
        proc = self.run(
            "metro", *cmd, "--localhost", "--port", "8081", env=env, spawn=True
        )
        self.probe(proc, 8081, "/status")
        self.emit(
            "metro_source", sha=self.get("git", "rev-parse", "HEAD"), pid=proc.pid
        )

    def probe(self, proc, port, route):
        for _ in range(100):
            require(proc.poll() is None, "not_ready")
            try:
                with urllib.request.build_opener(urllib.request.ProxyHandler({})).open(
                    f"http://127.0.0.1:{port}{route}", timeout=3
                ) as response:
                    body = response.read(200000)
                    if port == 8081:
                        require(b"packager-status:running" in body, "not_ready")
                    if port == 3300:
                        require(
                            json.loads(body)["serial"] == self.device,
                            "identity_mismatch",
                        )
                    self.emit("reachable", pid=proc.pid)
                    return
            except OSError:
                time.sleep(1)
        raise Blocked("not_ready")

    def relay_tools(self):
        if getattr(self, "_relay_ready", False):
            return
        self.run(
            "mirror_dependencies",
            "npm",
            "ci",
            "--ignore-scripts",
            "--no-fund",
            "--no-audit",
            "--registry=https://registry.npmjs.org",
            "--userconfig=/dev/null",
            cwd=HERE,
        )
        suffix, h = CF[self.os]
        binary = HERE / "cloudflared"
        name = "cloudflared-" + suffix
        file = HERE / name if self.os == "ios" else binary
        download(
            "https://github.com/cloudflare/cloudflared/releases/download/2026.12.2/"
            + name,
            file,
            h,
        )
        if self.os == "ios":
            extract_binary(file, "cloudflared", binary)
        binary.chmod(0o700)
        self._relay_ready = True

    def open_relay(self, receive=False):
        relay = subprocess.Popen(
            ["node", str(HERE / "relay.cjs"), "receive" if receive else "preview"],
            cwd=HERE,
            env=self.env,
            stdin=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            start_new_session=True,
        )
        self.children.append(relay)
        config = {
            k: self.job[k] for k in ("id", "os", "viewer", "publicKey", "deadline")
        }
        if receive:
            config["workspace"] = self.job["workspace"]
        relay.stdin.write(json.dumps(config).encode())
        relay.stdin.close()
        return relay

    def mirror(self):
        self.relay_tools()
        if self.os == "ios":
            proc = self.run(
                "mirror",
                str(HERE / "node_modules/.bin/serve-sim"),
                "--host",
                "127.0.0.1",
                "-p",
                "3200",
                "--codec",
                "mjpeg",
                self.device,
                cwd=HERE,
                spawn=True,
            )
            self.probe(proc, 3200, "/")
        else:
            work = HERE / "serve-emu"
            work.mkdir()
            archive = HERE / "mirror.tgz"
            download(
                "https://codeload.github.com/expo/serve-emu/tar.gz/" + EMU,
                archive,
                EMU_HASH,
            )
            self.run(
                "unpack",
                "tar",
                "-xzf",
                str(archive),
                "--strip-components=1",
                "-C",
                str(work),
            )
            input_adapter(work)
            env = dict(self.env)
            env["PATH"] = str(bun(self.os, "1.3.13")) + ":" + env["PATH"]
            self.run(
                "mirror_install",
                "bun",
                "install",
                "--frozen-lockfile",
                "--ignore-scripts",
                cwd=work,
                env=env,
            )
            self.run(
                "mirror_setup",
                "bun",
                "run",
                "--filter",
                "serve-emu",
                "setup",
                cwd=work,
                env=env,
            )
            proc = self.run(
                "mirror",
                "bun",
                "run",
                "packages/serve-emu/src/cli.ts",
                "-s",
                self.device,
                "--host",
                "127.0.0.1",
                "-p",
                "3300",
                "--stream-mode",
                "scrcpy",
                cwd=work,
                env=env,
                spawn=True,
            )
            self.probe(proc, 3300, "/health")
        relay = self.open_relay()
        if self.job["preview"] == "refresh":
            marker = inside(self.root, self.profile["marker"])
            original = marker.read_bytes()
            require(original.count(b"{title}") == 1, "source_mismatch")
            change = original.replace(
                b"{title}", b"{title} [HMR-" + self.job["id"][:5].encode() + b"]"
            )
            time.sleep(100)
            require(
                relay.poll() is None and marker.read_bytes() == original, "not_ready"
            )
            try:
                marker.write_bytes(change)
                self.emit("marker_applied")
                time.sleep(60)
            finally:
                if marker.read_bytes() == change:
                    marker.write_bytes(original)
            self.emit("marker_removed")
        require(relay.wait(timeout=980) == 0, "not_ready")

    def execute(self):
        require(
            (platform.system(), platform.machine())
            == (("Darwin", "arm64") if self.os == "ios" else ("Linux", "x86_64")),
            "unsupported_host",
        )
        require(time.time() < self.job["admitUntil"], "expired")
        self.source()
        # Validate the toolchain before executing any application scripts.
        if self.os == "android" and self.suite in ("smoke", "tests", "full"):
            require(os.access("/dev/kvm", os.R_OK | os.W_OK), "kvm_missing")
            self.emit("kvm")
            self.sdk = self.prepare_sdk(android_packages(self.profile["android"]["ndk"]))
        self.emit("prepare")
        self.prepare()
        if self.suite in ("smoke", "tests", "full"):
            if self.os == "ios":
                self.ios()
            else:
                self.android()
            self.verify()
            if self.job["preview"] != "batch":
                self.mirror()
        self.verify()

    def close(self):
        for proc in reversed(self.children):
            terminate(proc)
        if self.os == "ios" and self.device:
            try:
                self.run(
                    "shutdown", "xcrun", "simctl", "shutdown", self.device, timeout=45
                )
            except Exception:
                self.emit("shutdown", "failed", 1)


def main():
    if HERE == BASE and len(sys.argv) == 3 and sys.argv[1] == "--android-image":
        # Immutable image preparation. No repo, credential, device, or interactive input.
        signal.alarm(900)
        run = Check(dict(id="image", profile=dict(kind="native"), os="android",
                         suite="image", deadline=time.time() + 900))
        try:
            run.provision(android_packages(sys.argv[2]), None, image=True)
            (BASE / "instance").write_bytes(os.urandom(32))
            return 0
        except ImageNeedsInput:
            # No partial SDK or marker. prepare_sdk will re-check the grant and
            # manifests, then install in the disposable worker on this same run.
            (BASE / "instance").unlink(missing_ok=True)
            shutil.rmtree(BASE / "sdk")
            run.emit("sdk_image_deferred")
            return 0
        finally:
            signal.alarm(0)
            run.close()
    if not HERE.name.startswith("mobile-check-"):
        return 2
    if len(sys.argv) == 3 and sys.argv[1] == "--native-core":
        return run_core_tests(sys.argv[2])
    if sys.argv[1:] != ["--cloud"]:
        return 2
    request = json.load(sys.stdin)
    run = Check(request)

    def timeout(*_):
        raise Blocked("timeout")

    signal.signal(signal.SIGALRM, timeout)
    signal.signal(signal.SIGTERM, timeout)
    signal.alarm(max(1, int(request["deadline"] - time.time())))
    try:
        run.execute()
    except Blocked as e:
        run.emit("blocked", str(e), 1)
        return 1
    except FileNotFoundError:
        run.emit("blocked", "missing_tool", 1)
        return 1
    except Exception:
        run.emit("blocked", "failed", 1)
        return 1
    finally:
        signal.alarm(0)
        run.close()
    run.emit("complete")
    return 0


if __name__ == "__main__":
    sys.exit(main())
