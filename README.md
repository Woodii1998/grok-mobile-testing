# Grok mobile testing

A repository-local skill for Debug validation of Expo React Native and Swift/Kotlin apps on Grok Build. The local machine schedules the work and displays an optional browser preview. The cloud worker checks the requested source, runs tests, installs the app and compares package hashes.

**Experimental.** Availability of macOS, nested virtualization, preinstalled SDKs, live Build logs and outbound networking varies by environment. The worker runs during the [environment Build](https://docs.grok.com/build/agents-window/cloud-agent/builds). A snapshot ends running processes. No platform or billing outcome is guaranteed.

## Install

Review a specific full commit. Install only [skills/grok-mobile-testing](skills/grok-mobile-testing) at that commit under your project's `.agents/skills/` directory with your skill installer. Do not overwrite existing skills. Keep your project profile separate. Verify file contents after download and restart your client to refresh discovery.

The SDK requests a 180-day credential at login and reuses it locally across projects and worktrees. Keep personal keys outside repositories. Cloud workers receive no SDK login key.

See the [runbook](skills/grok-mobile-testing/references/runbook.md) for prerequisites, commands, testing, browser pairing, safety limits and cleanup. Check remote main, a same-repository pull request (`--pr`) or a published branch (`--branch`). To test local work without pushing it, add `--workspace /path/to/repo`. Choose a local commit with `--commit HEAD` or use current tracked files plus any selected new files. Review the plan and bind the run to its fingerprint. Nonempty changes travel through an authenticated temporary tunnel, including in batch mode. This project is independent of the platform vendors.

## Preparing Android devices

After reviewing the exact installer terms, an owner can opt in to automatic preparation for a specific account and repository on this workstation. Follow the [Android instructions](skills/grok-mobile-testing/references/runbook.md#optional-android-provisioning) to opt in, supply a single response or revoke. API authentication and Android tool availability are separate checks.

A reviewed repository Dockerfile lets each disposable environment start from the same toolchain recipe. Its cache contains no application checkout or stored user response. Older commits can provision tools in the temporary worker. Compare the image marker in the Build evidence to confirm actual layer reuse.

## Local checks for contributors

```sh
node --test test/*.test.mjs
PYTHONDONTWRITEBYTECODE=1 python3 -m unittest discover -s test
```

These offline tests require no cloud credentials or mobile development tools. They cover policy, local snapshots, input validation and evidence handling. Run `node skills/grok-mobile-testing/scripts/mobile.mjs setup` first to include the loopback SSH transfer test with the pinned dependencies. They do not verify the remote platforms.

## Dependencies

Lockfiles pin npm packages. Installation disables npm lifecycle scripts. The [official SDK](https://docs.grok.com/build/agents-window/sdk/typescript) is installed separately under its own terms. The runner uses the [environment API](https://docs.grok.com/build/agents-window/cloud-agent/api/endpoints), ssh2 and ws. Cloud-only dependencies include Bun, serve-sim, [Expo serve-emu](https://github.com/expo/serve-emu) and cloudflared. The temporary Android adapter modifies a pinned tool copy for explicit Unicode paste. Upstream tools, SDKs, images and your app's dependencies retain their own licenses. No third-party binaries are included.

MIT license for the original skill code.
