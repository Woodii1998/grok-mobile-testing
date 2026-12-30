import fs from 'node:fs'
import path from 'node:path'
import { check, github, sha, sha256 } from './policy.mjs'
import { kit, root, secure, read, save, credentialFile } from './runtime.mjs'

export const license = '04014192ecec9cc6ad88bf0495cce9be4b8f715471cd514c2ee1e3f827b4583e'
export const deviceSuite = (job) =>
  job.os === 'android' && ['smoke', 'tests', 'full'].includes(job.suite)

// One local choice per repository. No answer, account id or repo setting is
// accepted from a checkout. Revocation is local and also works after logout.
export function permission(repo, owner, action = 'status', digest, state = root) {
  check(github(repo) === repo && ['allow', 'revoke', 'status'].includes(action), 'invalid_sdk_scope')
  const dir = secure(path.join(secure(state), 'android'))
  const name = sha256(repo) + '.json'
  const file = credentialFile(path.join(dir, name))
  if (action === 'revoke') {
    fs.rmSync(file, { force: true })
    return false
  }
  check(/^[a-f0-9]{64}$/.test(owner), 'invalid_sdk_scope')
  if (action === 'allow') {
    check(digest === license, 'license_required')
    save(dir, name, { schema: 1, repo, owner, digest })
  }
  if (!fs.existsSync(file)) return false
  const p = read(file)
  return p?.schema === 1 && p.repo === repo && p.owner === owner && p.digest === license
}

export function recurringInput(job, owner, state = root) {
  if (!deviceSuite(job) || !permission(job.profile.repo, owner, 'status', undefined, state)) return
  return {
    repo: job.profile.repo, sha: job.sha, digest: license, answer: 'y',
    until: Math.min(job.deadline, Math.floor(Date.now() / 1000) + 3600),
  }
}

// The platform's layer cache is independent of each ephemeral environment.
// Never interpolate app sources, grants, job IDs, task timestamps or credentials.
// The image installer reads EOF. Only the disposable worker can relay a response.
export function androidBase(version, ndk) {
  check(sha.test(version) && /^\d{2}\.\d\.\d{7,8}$/.test(ndk), 'invalid_android_base')
  const worker = sha256(fs.readFileSync(path.join(kit, 'scripts/cloud.py')))
  const url = 'https://raw.githubusercontent.com/Woodii1998/grok-mobile-testing/' +
    version + '/skills/grok-mobile-testing/scripts/cloud.py'
  const dockerfileContents = [
    'FROM node:24-bookworm@sha256:6d0f2491e51b4048eed896495be5b492622e469ccfd8f232ca01304ad639c40c',
    'RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends ' +
      'openjdk-17-jdk-headless python3 git unzip zip sudo rsync libgl1 libglu1-mesa libnss3 ' +
      'libpulse0 libx11-6 libxcomposite1 libxcursor1 libxi6 libxkbcommon0 libxrandr2 libxtst6 ' +
      'libasound2 libxcb-cursor0 libxkbcommon-x11-0 libdbus-1-3 libvulkan1 && rm -rf /var/lib/apt/lists/*',
    'RUN mkdir /opt/gmt && cd /opt/gmt && curl -fsS --retry 3 ' + url + ' -o cloud.py && ' +
      'echo "' + worker + '  cloud.py" | sha256sum -c - && ' +
      'python3 -I cloud.py --android-image ' + ndk + ' && rm cloud.py && chmod -R a+rX /opt/gmt',
  ].join('\n') + '\n'
  return { dockerfileContents }
}
