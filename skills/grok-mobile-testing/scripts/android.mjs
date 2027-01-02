import fs from 'node:fs'
import path from 'node:path'
import { check, github, sha, sha256 } from './policy.mjs'
import { kit, root, secure, read, save, credentialFile, local } from './runtime.mjs'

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

// Image export and the provider's desktop setup can outlast normal startup.
// Allow 15 extra minutes, leaving at least 35 minutes for the actual checks.
// Never extend the install response, relay credentials, or overall deadline.
export function imageAdmission(job) {
  check(deviceSuite(job) && job.androidManaged && job.androidImage, 'invalid_android_base')
  return Math.min(job.admitUntil + 15 * 60, job.sdkInput.until, job.deadline - 35 * 60)
}

// Log scans can span several API pages. Poll long-running Android batches
// less often, keeping the original cadence during upload, preview and startup.
export function batchPollMs(job, phase) {
  if (phase === 'IN_PROGRESS' && job.androidManaged && deviceSuite(job) &&
      job.preview === 'batch' && !job.workspace && job.deadline > Date.now() / 1000 + 90)
    return 60000
  return 15000
}

// Inline Dockerfiles are gated by the provider. Only select the reviewed recipe
// in the exact remote source. Older branches (and offline lookups) go cold.
const directory = '.agents/skills/grok-mobile-testing/references/android'
export const imageConfig = {
  dockerfile: '../' + directory + '/Dockerfile',
  context: '../' + directory,
}

export function androidBase(repo, ref, ndk, run = local) {
  check(sha.test(ref) && github(repo) === repo, 'invalid_android_base')
  if (ndk !== '27.1.12297006') return
  const recipe = fs.readFileSync(path.join(kit, 'references/android/Dockerfile'))
  let file
  try {
    file = JSON.parse(run('gh', ['api', 'repos/' + repo + '/contents/' + directory +
      '/Dockerfile?ref=' + ref, '--jq', '{type,encoding,content}']))
  } catch (e) {
    if (e.safe === 'local_gh_failed') return
    throw e
  }
  check(file.type === 'file' && file.encoding === 'base64' &&
    Buffer.from(file.content, 'base64').equals(recipe), 'android_recipe_mismatch')
  return { build: imageConfig, digest: sha256(recipe) }
}
