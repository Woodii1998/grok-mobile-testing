# Runbook

## Trust and prerequisites

Use a reviewed installation on a trusted macOS or Linux host with Node 24+, npm, authenticated GitHub CLI and Grok CLI. Use the user-approved account and project, a reviewed remote base and any selected local changes, existing personal single-repository access, Ultra with metered usage disabled and enough available quota. Unknown or partial quota results block launch. The 90% threshold is a safety margin, not a spending limit. Check current provider terms separately. This tool uses the official SDK for identity and a documented environment API for Build execution. It does not start a model agent. Per-agent charges are unavailable here.

Copy [native.json](native.json) or [expo.json](expo.json) **outside the skill**. Supply the exact identifiers for your project. Both platforms must share the app ID. Never point native projects at a legacy JavaScript client. An optional Expo `android.channelScript` may name a reviewed `scripts/*.mjs` wrapper implementing `google-play build`, `versions` and `start`. Set `android.tasks` to the reviewed Gradle module tests. A channel wrapper requires a nonempty task list for Android tests or full. Only pass trusted values as separate arguments. Do not source project files into a shell.

## Commands

From the verified skill directory, substitute the actual absolute path, independent repository name and full SHA values. Every operation prints JSON lines. Keep run metadata private.

```sh
cli=scripts/mobile.mjs
profile=/trusted/project/.agents/grok-mobile.json
repo=example-org/orbit
node "$cli" setup
node "$cli" doctor "$profile" "$repo"
node "$cli" login
node "$cli" doctor "$profile" "$repo"
node "$cli" plan "$profile" "$repo" "$app_sha" ios tests view "$skill_sha"
node "$cli" start "$profile" "$repo" "$app_sha" ios tests view "$skill_sha" --approved
node "$cli" status "$id"
# Only when status reports needs_trigger
node "$cli" trigger "$id" --approved
node "$cli" watch "$id"
node "$cli" resume "$id"
node "$cli" artifacts "$id"
```

The first SDK login requests a 180-day personal key in a separate private store. Later logins reuse a valid key without extending its original expiry. If an email check appears, open the official confirmation in the same browser and finish in the original tab. Never paste a confirmation link into chat or logs. CLI login alone does not establish SDK access.

Require a zero exit from `doctor` and both `sdk: true` and `environmentRead: true`. The latter verifies the selected personal environment and reads its Build list without creating anything. `keyFormat` is a format hint only. A successful read cannot prove write access or log access. A 401 or 403 warrants checking the account and existing permissions before any submission. Do not broaden permissions automatically.

With no selector, the checkout base is remote `main`. Plain `plan` validates arguments offline. Use this mode only when main is the repository default. A branch or PR plan also reads GitHub. To check an open PR in the same repository, use the reviewed head SHA, not the merge commit. For a named non-default branch, replace `--pr 42` with `--branch feature/preview` throughout.

```sh
node "$cli" doctor "$profile" "$repo" --pr 42
node "$cli" plan "$profile" "$repo" "$app_sha" ios checks batch "$skill_sha" --pr 42
node "$cli" test "$profile" "$repo" "$app_sha" ios checks batch "$skill_sha" --pr 42 --approved
```

Never run unreviewed PR code. Use one selector on `doctor`, `plan` and `start`, `test` or `update`. Subsequent operations use the saved target. Forks, closed PRs, the reserved factory-data branch, raw Git refs and ambiguous options are rejected. Stop on a moved branch. Inspect the new commit before a separate run. Recheck the current PR head before reporting coverage.

A saved environment may have an automatic default-branch Build. Wait during `preparing_environment`. That Build never counts for an explicit branch. Only at `needs_trigger`, use `trigger` once. It checks the pinned commit again and sends a [draft Build](https://docs.grok.com/build/agents-window/cloud-agent/api/endpoints#start-an-environment-build) with the selected branch name in `refs`. Require matching `requestedRefs`, `repoCommits` and worker source evidence before trusting the result. The worker requires a clean checkout at the expected SHA before project setup. A `SKIPPED` Build ends polling and clears preview secrets without verifying tests. Remove its environment like any other finished run.

The trigger refuses conflicting Builds and records the attempt before sending. If the response is ambiguous, inspect status and never remove the request lock. Run status again after watch for a fresh quota reading.

Use `login` only for missing, expired or revoked credentials. Verify the account in the official browser flow. Do not share callback links. The SDK stores the key in `~/.local/state/grok-mobile-testing/auth.json` on this machine, shared across checkouts. For a separate store, set `MOBILE_SDK_STORE` to an absolute path in an existing private directory outside Git, including for login. Use 0700 directories and 0600 files. Check `sdkExpiresAtMs` for the issued expiry. Leave the persistent store in place when cleaning up jobs. Remove only deliberately temporary credentials. Revoke keys in the provider dashboard if needed. The longer lifetime never applies to tunnel keys, pairing codes or installer responses.

Use `android` for the second platform. `test` requires `batch`. `update` uses the same arguments as start and creates a separate run for the next commit or workspace snapshot. `resume` rechecks the existing Build by ID. Do not claim it reboots a sleeping VM. The first JSON line with a run ID may precede a transport failure. Keep the run ID and use `resume` or `status`. Never repeat the creation command for an uncertain submission.

If creation lost its reply, `status`, `resume`, `watch` and explicit removal look up the exact run name in the personal environments for that repository. The SDK must confirm ownership, ID, name, repository, install digest and platform before binding the ID. No match may indicate a delay. Recheck later. Duplicate names or failed checks block recovery and deletion. Do not edit the state or trigger a build to recover it. Keys remain private until the preview ends, you stop the run, or expired secrets are cleared with `sweep`. A stopped run or a closed admission window cannot request a new build. You can still inspect and remove the environment.

| Suite | Work |
| --- | --- |
| smoke | Debug build, device selection, install digest, launch and optional mirror |
| tests | Smoke plus native XCTest, connected Android tests or configured JVM tests as applicable |
| full | Tests plus Expo types, SQLite and Jest or the native-core Python suite when present |
| jest, sqlite, types | Expo only, batch, project Jest, test:sqlite or platform TypeScript |
| core | Native only, batch, sibling native-core tests |
| checks | Expo docs:check or native tools/check_docs.py and tools/check_migration.py |
| regression | Batch only, Expo checks, types, SQLite and Jest or native checks and core |

Expo Android JVM tests use a temporary Gradle init script to prefer [Google's Maven Central mirror](https://docs.cloud.google.com/docs/buildpacks/java) for the Robolectric group, [Robolectric runtime downloads](https://robolectric.org/configuring/) and React Android. This avoids shared network rate limits on large test artifacts. The script is passed only to the test invocation. It does not edit the project or change APK assembly. Independent tasks continue after a failure to collect reports. A failed Gradle command always fails validation, even when partial JUnit results pass. Diagnostics use fixed categories and do not print repository URLs or credentials.

Check whether tests depend on large files tracked by Git LFS. The isolated checkout retains LFS pointers. Native checks and regression runs may reuse complete provider files after size and digest verification. No additional LFS fetch is performed. Do not certify coverage that requires them.

The Expo runner expects Bun 1.3.7, a frozen lockfile, a dev client with the configured link scheme and committed native projects. It runs the platform resolution test when present. Native projects use Xcode Debug and Gradle Debug directly. Android needs accessible KVM, preaccepted SDK terms, SDK tools, JDK 17, a writable SDK and an x86_64 API 35 image. Missing tools may require a different prepared image. By default no license input is supplied. A simulator bundle or debug APK does not verify production signing or physical sensors.

## Local changes without a push

For current work, use a trusted local Git checkout of the same GitHub repository. The local object store must contain the selected remote base from `doctor`. Fetch that base if missing. Use the verified CLI and profile, even when testing edits to the skill itself. No selector uses main as the base. You can also keep the same `--pr` or `--branch` selector throughout. Only the base and public worker commit must already be available remotely.

```sh
root=/trusted/project
node "$cli" doctor "$profile" "$repo" --workspace "$root"
node "$cli" plan "$profile" "$repo" "$app_sha" ios checks batch "$skill_sha" --workspace "$root"
# After reviewing files and omittedUntracked, use workspace.fingerprint as fingerprint.
node "$cli" test "$profile" "$repo" "$app_sha" ios checks batch "$skill_sha" --workspace "$root" --snapshot "$fingerprint" --approved
node "$cli" watch "$id"
```

- The worktree includes local commits and current tracked files, including staged additions, later edits and deletions. It preserves your index. Add `--include relative/file` for each selected new file, or `--include-untracked` for all non-ignored untracked files. Review the exact diff against the base, including reversions if your branch is behind. Keep secrets and unrelated changes out. Filename and token checks catch only common cases.
- For just a local commit, use `--workspace "$root" --commit HEAD` or its full SHA. Keep identical source options on doctor, plan and submission. Use the same fingerprint for both platforms. Any change to captured content requires a fresh plan. Existing authorization covering that scope suffices.
- The worker receives metadata in the environment configuration. A nonempty binary Git patch (up to 64 MiB) is cached privately on submission. Even in batch mode, `watch` sends it through a short-lived Cloudflare Quick Tunnel using SSH over WSS with pinned host and client keys. The receiver permits one digest-bound file and no shell or port forwarding. The provider sees connection metadata. Use only where this transport and sharing the selected source with the cloud are authorized. Do not upload private assets. Conflicts, sparse checkouts, changed links and modified materialized LFS objects need separate handling. Unchanged materialized LFS objects retain their pointers.
- Keep `watch` running. At `needs_trigger`, trigger once as above and watch the same ID again. On connection failure resume `watch` on that ID within the 15-minute upload window. `status` and `resume` only inspect progress. Acknowledgement, terminal cleanup, `stop` or an expired-job `sweep` clears the local patch. Remove the temporary environment after use. The project can persist in the cloud Build snapshot.
- Check the base SHA, `workspace_tree` (Git tree ID and patch SHA-256), `workspaceConfirmed` and `sourceConfirmed`. The worker applies the delta only in its isolated checkout and verifies the tree before and after tests. Report the tested snapshot separately from remote PR checks. Never infer PR or release coverage from local results.

## Live review

Use `batch` to skip interactive preview forwarding. A nonempty workspace patch still needs a temporary upload tunnel. `view` and `refresh` use a temporary Cloudflare Quick Tunnel carrying authenticated SSH over WSS. Only the selected mirror loopback port is permitted. The provider sees connection metadata. Do not use this path where external transport is prohibited. A separate user approval is needed for any expansion of access. No remote shell is offered.

```sh
node "$cli" preview "$id"
# In another trusted shell, use the pairing code shown in your new tab.
node "$cli" pair "$id" "$code"
```

Wait for previewAvailable. Open only the printed loopback URL in the intended browser. Pair the code from that tab within two minutes, then reload. The HTTP-only cookie stays in that browser. Check an actual moving frame and app state before and after each input. Do not use a web build or static screen as evidence. The SSH tunnel expires after at most 15 minutes. A lost tunnel may require a fresh run. For Expo `refresh`, choose a trusted TSX marker file containing exactly one title expression `{title}`. The isolated worker adds a short label after 100 seconds and restores it 60 seconds later. Confirm it appears and disappears with preserved UI state on the same Metro process. A file edit alone proves no visible refresh.

## Cleanup and evidence

```sh
node "$cli" stop "$id" --remove-environment
node "$cli" sweep
```

Stop without the flag closes the local preview only. With the flag the CLI removes the run-specific personal environment after owner, repository, name and install hash checks. Use it after recording the final build state. Deletion does not prove immediate machine termination. The worker normally has 25 minutes to start. Only reviewed Android image jobs with a matching recurring decision have up to 40 minutes for image export and system setup, capped by the installation response expiry. The 75-minute overall deadline from submission is unchanged. With recurring Android setup, batch builds and connected tests may each use up to 40 minutes within that shared deadline. The worker still requires the full test report. Plain managed Android batches poll running builds once per minute to reduce API usage. Upload and preview polling stays unchanged. Provider timeouts may be shorter. Sweep removes expired local relay secrets, including those left after a crash. A Build snapshot cannot preserve running services. Check for leftovers if interrupted.

Status output and the local result file contain filtered evidence only. The CLI checks the provider commit, recorded source, required stages, test reports and installed digest where applicable. Treat `verified` as a check of automated evidence only. Report skipped cases and browser interaction separately.

For native Python suites, `native_core_summary.tests` is the unittest total, which includes skipped methods. The summary also gives `skipped`, `errors` and `failures`. A nonzero or missing skip count prevents full verification. Events named `skip_input_unset`, `skip_data_unavailable` and `skip_other` carry counts by category. They never include raw reasons or private input paths. A skipped class or module can lack an individual test count, so avoid inferring passed cases by subtraction. A preview may still be available when coverage is incomplete.

No APK, app bundle, raw logs, private source, browser content or credentials are downloaded as artifacts. Inspect failed stages by name and exit code. On a Gradle failure, inspect the partial JUnit totals and the original command exit code separately. A failed_case digest is SHA-256 of the lowercase test method name, limited to twenty distinct names for Gradle. A failure can prevent later cases from running. Missing, skipped, incomplete or conflicting evidence must stay unverified. Use an isolated account without production secrets. The remote app and dependencies execute code as the cloud user and must be trusted. Log filtering and path checks are not a sandbox.


## Optional Android provisioning

An existing SDK can be used without installer input. Do not infer installation consent from a request to test, an earlier install, a repository file or a prior job. The owner must review the exact agreement and explicitly choose either one installation or recurring installation and caching for each selected repository. A refusal means stop. Never invent a response.

The optional installer supports stable packages under the single `android-sdk-license` entry in [Google's repository metadata](https://dl.google.com/android/repository/repository2-3.xml) and [Google APIs image metadata](https://dl.google.com/android/repository/sys-img/google_apis/sys-img2-3.xml). Check the current website terms as well. Show the owner the complete installer entry. Compare its UTF-8 SHA-256 after removing whitespace to the constant in the trusted worker. Other terms require a new review. The installer uses verified Android command-line tools and a pinned Eclipse Temurin JDK 17 when necessary.

### Recurring installation

Only after the owner accepts the reviewed installer terms and authorizes recurring use, run `node "$cli" android-sdk "$profile" "$repo" allow "$digest"` once for each approved repo. Revoke locally with `node "$cli" android-sdk "$profile" "$repo" revoke`. The private file under `~/.local/state/grok-mobile-testing/android/` binds the account, repository and reviewed license digest. A different account or updated agreement needs a fresh decision. Revocation prevents future submissions from using this grant. It cannot cancel a running job or remove provider caches.

The existing `doctor.sdk` and `grokSdkAuthenticated` report API authentication. Only a Build can check the actual Android SDK. When `androidAuto` is true, Android smoke, tests and full runs derive an expiring reply for the current SHA at submission. The [reviewed Dockerfile](android/Dockerfile) caches only the toolchain using Grok's [image layers](https://docs.grok.com/build/agents-window/cloud-agent/docker-image). It never copies a project or includes a license response. If the reviewed terms require interactive input during the image build, the installer discards the partial SDK. The same job can then install a temporary SDK with its scoped response. Changed terms or failed package checks still block installation. A fresh emulator and Gradle home are created for each run. Compare the random layer marker digest in `sdk_image` across runs to verify reuse. Different markers mean separate preparations. An absent recipe on older branches or an unavailable image falls back to temporary installation (`sdk_fresh`). After a confirmed image failure, use `--android-cold` on a new submission to omit the custom image. Automated retries require an explicit image failure, `logsComplete: true`, `workerEventSeen: false`, an empty event list and confirmed environment removal. Generic terminal failures, truncated reads and previously observed worker output are insufficient. Use `--android-cold` directly on a trusted older branch if it carries a different recipe. Check live terms and installed package metadata on both paths. Never retry an ambiguous write or accept new terms.

### Single installation

Only after a direct positive response, the operator may transmit it with `--sdk-input` followed by an absolute path after `--approved`. Use a fresh private file in the operator's state directory under `responses/` with 24 random lowercase hex characters and the suffix `.json`. Use mode 0700 for the directory and 0600 for the file. Supply exactly the lowercase `repo`, full app `sha`, reviewed `digest`, the user's single-letter installer `answer` and Unix expiry `until` within the next hour. Never share or commit the record. The CLI consumes the file on submission. The response is sent as part of this temporary environment's configuration. The worker checks the stable manifests, exact prompt text, scope and expiry before delivering a single answer to the requested package install. An installer may finish without asking a question. In that case no input is sent. The scoped response, stable terms and actual package metadata are still required. No bulk license command is run. Remove the temporary environment after collecting evidence.
