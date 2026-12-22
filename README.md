# Grok mobile testing

A repository-local skill for Debug validation of Expo React Native and Swift/Kotlin apps on Grok Build. The local machine schedules the work and displays an optional browser preview. The cloud worker checks the requested source, runs tests, installs the app and compares package hashes.

**Experimental.** Availability of macOS, nested virtualization, preinstalled SDKs, live Build logs and outbound networking varies by environment. The worker runs during the [environment Build](https://docs.grok.com/build/agents-window/cloud-agent/builds). A snapshot ends running processes. No platform or billing outcome is guaranteed.

## Install

Review a specific full commit. Install only [skills/grok-mobile-testing](skills/grok-mobile-testing) at that commit under your project's `.agents/skills/` directory with your skill installer. Do not overwrite existing skills. Keep your project profile separate. Verify file contents after download and restart your client to refresh discovery.

See the [runbook](skills/grok-mobile-testing/references/runbook.md) for prerequisites, commands, testing, browser pairing, safety limits and cleanup. Start with a batch check on remote main, an open same-repository pull request (`--pr`) or a published non-default branch (`--branch`). Review the exact commit before running it. Local changes are never sent. Only enable the external tunnel where permitted. This project is independent of the platform vendors.

## Local checks for contributors

```sh
node --test test/*.test.mjs
PYTHONDONTWRITEBYTECODE=1 python3 -m unittest discover -s test
```

These offline tests require no cloud credentials or mobile development tools. They cover policy, input validation and evidence handling. They do not verify the remote platforms.

## Dependencies

Lockfiles pin npm packages. Installation disables npm lifecycle scripts. The [official SDK](https://docs.grok.com/build/agents-window/sdk/typescript) is installed separately under its own terms. The runner uses the [environment API](https://docs.grok.com/build/agents-window/cloud-agent/api/endpoints), ssh2 and ws. Cloud-only dependencies include Bun, serve-sim, [Expo serve-emu](https://github.com/expo/serve-emu) and cloudflared. The temporary Android adapter modifies a pinned tool copy for explicit Unicode paste. Upstream tools, SDKs, images and your app's dependencies retain their own licenses. No third-party binaries are included.

MIT license for the original skill code.
