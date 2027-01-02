import { check, github, sha } from './policy.mjs'

export const terminal = (phase) =>
  ['SUCCEEDED', 'FAILED', 'CANCELLED', 'CANCELED', 'SKIPPED'].includes(phase)

function branchName(value) {
  check(
    typeof value === 'string' &&
      /^[\p{L}\p{N}_][\p{L}\p{N}_./+-]{0,199}$/u.test(value) &&
      !value.startsWith('refs/') &&
      value !== 'HEAD' &&
      value !== 'factory-data' &&
      !/^[0-9a-f]{40}$/i.test(value) &&
      !value.includes('..') &&
      !value.endsWith('.') &&
      value.split('/').every((part) => part && !part.startsWith('.') && !part.endsWith('.lock')),
    'invalid_branch',
  )
  return value
}

// Source selection belongs to the caller, never to the checked-in project profile.
export function options(args, submit) {
  const result = {}
  for (let i = 0; i < args.length; i++) {
    const key = args[i]
    if (submit && key === '--approved' && !result.approved) result.approved = true
    else if (submit && key === '--android-cold' && !result.cold) result.cold = true
    else if (submit && key === '--sdk-input' && !result.input) {
      result.input = args[++i]
      check(result.input?.startsWith('/'), 'untrusted_input_path')
    } else if (key === '--workspace' && !result.workspace) {
      result.workspace = args[++i]
      check(result.workspace && !result.workspace.startsWith('--'), 'workspace_root_required')
    } else if (key === '--commit' && !result.commit) {
      result.commit = args[++i]
      check(result.commit === 'HEAD' || sha.test(result.commit), 'invalid_local_commit')
    } else if (key === '--include') {
      const file = args[++i]
      check(file && !file.startsWith('--'), 'untracked_file_not_found')
      ;(result.include ??= []).push(file)
    } else if (key === '--include-untracked' && !result.untracked) {
      result.untracked = true
    } else if (key === '--snapshot' && !result.snapshot) {
      result.snapshot = args[++i]
      check(/^[a-f0-9]{64}$/.test(result.snapshot), 'invalid_snapshot')
    } else if (key === '--branch' && !result.target) {
      result.target = { branch: branchName(args[++i]) }
    } else if (key === '--pr' && !result.target) {
      const number = args[++i]
      check(/^[1-9][0-9]{0,9}$/.test(number), 'invalid_pr')
      result.target = { pr: Number(number) }
    } else check(false, 'unknown_or_duplicate_option')
  }
  check(!submit || result.approved, 'explicit_approval_required')
  check(
    result.workspace || !(result.include || result.untracked || result.commit || result.snapshot),
    'workspace_root_required',
  )
  check(
    !(result.include && result.untracked) &&
      !(result.commit && (result.include || result.untracked)),
    'conflicting_workspace_options',
  )
  check(!submit || !result.workspace || result.snapshot, 'review_snapshot_first')
  return result
}

export function resolveSource(repo, target, get) {
  if (!target) {
    const value = get('commits/main', '{sha:.sha}')
    check(sha.test(value.sha), 'unknown_head')
    return { sha: value.sha }
  }
  let branch, defaultBranch, prHead
  if (target.pr !== undefined) {
    check(Number.isSafeInteger(target.pr) && target.pr > 0, 'invalid_pr')
    const pr = get(
      'pulls/' + target.pr,
      '{number,state,base:.base.repo.full_name,repo:.head.repo.full_name,branch:.head.ref,sha:.head.sha,defaultBranch:.base.repo.default_branch}',
    )
    check(pr.number === target.pr && pr.state === 'open', 'pr_not_open')
    check(github(pr.base) === repo && github(pr.repo) === repo, 'cross_repository_pr')
    branch = branchName(pr.branch)
    check(target.branch === undefined || target.branch === branch, 'pr_branch_changed')
    defaultBranch = pr.defaultBranch
    prHead = pr.sha
  } else {
    branch = branchName(target.branch)
    defaultBranch = get('', '{branch:.default_branch}').branch
  }
  check(typeof defaultBranch === 'string' && defaultBranch.length > 0, 'unknown_default_branch')
  check(branch !== defaultBranch, 'default_branch_override')
  const ref = get(
    'git/ref/heads/' + branch.split('/').map(encodeURIComponent).join('/'),
    '{ref,type:.object.type,sha:.object.sha}',
  )
  check(
    ref.ref === 'refs/heads/' + branch && ref.type === 'commit' && sha.test(ref.sha),
    'unknown_head',
  )
  check(target.pr === undefined || prHead === ref.sha, 'pr_head_changed')
  return { sha: ref.sha, target: { ...target, branch } }
}

export function draftRequest(state) {
  if (!state.target) return { draft: true }
  const repoUrl = 'https://github.com/' + github(state.job.profile.repo)
  return { draft: true, refs: [{ repoUrl, ref: branchName(state.target.branch) }] }
}

// An environment save can start a default-branch Build independently of the draft.
// Only the explicit manual draft can be evidence for a branch run.
export function selectBuild(page, state, requested) {
  check(Array.isArray(page.items) && !page.nextCursor, 'incomplete_build_list')
  const builds = page.items
  if (!state.target) {
    check(builds.length <= 1, 'multiple_builds')
    const refs = builds[0]?.requestedRefs ?? []
    check(Array.isArray(refs) && refs.length === 0, 'unexpected_build_refs')
    return { build: builds[0] }
  }

  let build,
    preparing = false
  for (const b of builds) {
    check(b.environmentId === state.env, 'wrong_environment')
    const refs = b.requestedRefs ?? []
    check(Array.isArray(refs), 'invalid_requested_refs')
    if (['CONFIG_CHANGE', 'RECURRING'].includes(b.trigger) && !b.draft && refs.length === 0) {
      if (!terminal(b.status)) preparing = true
      continue
    }
    check(
      requested && b.trigger === 'MANUAL' && b.draft === true && b.source === 'API',
      'unexpected_branch_build',
    )
    check(!state.build || state.build === b.id, 'unrecognized_build')
    check(!build, 'multiple_builds')
    // A known skipped draft can have no checkout metadata. Never treat it as proof.
    const skipped = state.build === b.id && b.status === 'SKIPPED' && refs.length === 0
    check(
      skipped ||
        (refs.length === 1 &&
          github(refs[0].repoUrl) === state.job.profile.repo &&
          refs[0].ref === state.target.branch),
      'build_ref_mismatch',
    )
    build = b
  }
  return { build, preparing }
}
