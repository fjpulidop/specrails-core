#!/usr/bin/env node
// Staging → main promotion, run by .github/workflows/staging-promotion.yml.
//
//   node scripts/staging-promotion.mjs pr     (on every push to staging)
//     Opens the "promote staging to main" pull request when staging holds
//     changes main lacks and none is open; otherwise refreshes its body with
//     the commits it would release. Nothing to promote: does nothing.
//
//   node scripts/staging-promotion.mjs sync   (on every push to main)
//     Brings main (a promotion merge, the release-please release commit) back
//     into staging: fast-forward when possible, else a merge commit. A merge
//     that conflicts is never forced: it opens a main → staging pull request.
//
// Needs `git` with origin fetched in full, and `gh` with GH_TOKEN. Pure helpers
// are exported for scripts/staging-promotion.test.mjs.
import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import { pathToFileURL } from 'node:url'

export const PROMOTION_TITLE = 'chore: promote staging to main'
export const PROMOTION_MARKER = '<!-- staging-promotion -->'
export const MAX_LISTED_COMMITS = 200

const SECTIONS = [
  ['breaking', '⚠️ Breaking changes'],
  ['feat', 'Features'],
  ['fix', 'Fixes'],
  ['perf', 'Performance'],
  ['other', 'Other changes'],
]

/** Conventional-commit section of a subject: breaking, feat, fix, perf or other. */
export function commitSection(subject, body = '') {
  const match = /^(\w+)(\([^)]*\))?(!)?:\s/.exec(subject)
  if ((match && match[3]) || /^BREAKING[ -]CHANGE:/m.test(body)) return 'breaking'
  const type = match?.[1]
  return type === 'feat' || type === 'fix' || type === 'perf' ? type : 'other'
}

/**
 * Pull request body listing what promoting staging would release, grouped the
 * way release-please will group it. `commits`: [{ sha, subject, body }] newest
 * first, merge commits excluded. `bundledCore`: Desktop's pinned-Core reminder.
 */
export function promotionBody({ commits, repository, bundledCore = false }) {
  const listed = commits.slice(0, MAX_LISTED_COMMITS)
  const lines = [
    PROMOTION_MARKER,
    `Promotes \`staging\` to \`main\`: ${commits.length} commit${commits.length === 1 ? '' : 's'} not released yet.`,
    'This pull request is opened and kept up to date automatically on every push to `staging`.',
    '',
  ]
  for (const [key, title] of SECTIONS) {
    const items = listed.filter(commit => commitSection(commit.subject, commit.body) === key)
    if (!items.length) continue
    lines.push(`### ${title}`, ...items.map(commit => `- ${commit.subject} (${repository ? `${repository}@` : ''}${commit.sha.slice(0, 9)})`), '')
  }
  if (commits.length > listed.length) lines.push(`…and ${commits.length - listed.length} older commits.`, '')
  lines.push(
    '### Before merging',
    '- [ ] Merge with a **merge commit** (not squash or rebase), so release-please lists every change in the changelog.',
    ...(bundledCore ? ['- [ ] The bundled Core is the one this release needs (`node scripts/bump-bundled-core.mjs <version>` on `staging`).'] : []),
    '',
    'After the merge, release-please opens the release pull request on `main`, and `staging` gets `main` back automatically.',
  )
  return lines.join('\n')
}

/** Parse `git log --format=%H%x1f%s%x1f%b%x1e` output. */
export function parseCommits(output) {
  return output.split('\x1e').map(entry => entry.replace(/^\n/, '')).filter(Boolean).map(entry => {
    const [sha, subject, body = ''] = entry.split('\x1f')
    return { sha: sha.trim(), subject: subject.trim(), body: body.trim() }
  })
}

function git(args, options = {}) {
  return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...options }).trim()
}
function gitOk(args) {
  return spawnSync('git', args, { stdio: 'ignore' }).status === 0
}
function gh(args, input) {
  return execFileSync('gh', args, { encoding: 'utf8', stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'], input }).trim()
}
function openPullRequest(base, head) {
  const found = JSON.parse(gh(['pr', 'list', '--base', base, '--head', head, '--state', 'open', '--json', 'number,url', '--limit', '1']))
  return found[0] ?? null
}

export function promotionPr({ repository = process.env.GITHUB_REPOSITORY ?? '', root = process.cwd() } = {}) {
  git(['fetch', '--quiet', 'origin', '+refs/heads/main:refs/remotes/origin/main', '+refs/heads/staging:refs/remotes/origin/staging'])
  // Trees, not commit ranges: the merge that brings main back adds a commit
  // main lacks while changing nothing, and must not open an empty promotion.
  if (gitOk(['diff', '--quiet', 'origin/main', 'origin/staging'])) {
    console.log('staging has nothing main lacks; no promotion pull request needed.')
    return
  }
  const commits = parseCommits(git(['log', '--no-merges', '--format=%H%x1f%s%x1f%b%x1e', 'origin/main..origin/staging']))
  const body = promotionBody({ commits, repository, bundledCore: fs.existsSync(`${root}/scripts/bump-bundled-core.mjs`) })
  const existing = openPullRequest('main', 'staging')
  if (existing) {
    gh(['pr', 'edit', String(existing.number), '--body-file', '-'], body)
    console.log(`Updated ${existing.url} (${commits.length} commits).`)
  } else {
    const url = gh(['pr', 'create', '--base', 'main', '--head', 'staging', '--title', PROMOTION_TITLE, '--body-file', '-'], body)
    console.log(`Opened ${url} (${commits.length} commits).`)
  }
}

export function syncStaging() {
  if (!gitOk(['ls-remote', '--exit-code', '--heads', 'origin', 'staging'])) {
    console.log('No staging branch; nothing to sync.')
    return
  }
  git(['fetch', '--quiet', 'origin', '+refs/heads/main:refs/remotes/origin/main', '+refs/heads/staging:refs/remotes/origin/staging'])
  if (gitOk(['merge-base', '--is-ancestor', 'origin/main', 'origin/staging'])) {
    console.log('staging already contains main.')
    return
  }
  const main = git(['rev-parse', 'origin/main'])
  if (gitOk(['merge-base', '--is-ancestor', 'origin/staging', 'origin/main'])) {
    // Everything staging had is on main now (the promotion merged): catch up.
    git(['push', 'origin', `${main}:refs/heads/staging`])
    console.log(`Fast-forwarded staging to ${main.slice(0, 9)}.`)
    return
  }
  git(['switch', '--quiet', '-C', 'staging', 'origin/staging'])
  const merged = spawnSync('git', ['merge', '--no-ff', '--no-edit', '-m', 'chore: bring main back into staging', 'origin/main'], { stdio: 'inherit' })
  if (merged.status === 0) {
    git(['push', 'origin', 'HEAD:refs/heads/staging'])
    console.log('Merged main into staging.')
    return
  }
  spawnSync('git', ['merge', '--abort'], { stdio: 'ignore' })
  const existing = openPullRequest('staging', 'main')
  if (existing) {
    console.log(`main conflicts with staging; resolve it in ${existing.url}.`)
    return
  }
  const url = gh(['pr', 'create', '--base', 'staging', '--head', 'main', '--title', 'chore: bring main back into staging', '--body-file', '-'],
    'main has changes that conflict with `staging`, so they could not be merged back automatically. Resolve the conflicts here (merge commit), or merge `main` into `staging` locally.')
  console.log(`main conflicts with staging; opened ${url} to resolve it.`)
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const command = process.argv[2]
  try {
    if (command === 'pr') promotionPr()
    else if (command === 'sync') syncStaging()
    else throw new Error('usage: staging-promotion.mjs pr|sync')
  } catch (error) {
    console.error(`[staging-promotion] ${error.stderr?.toString().trim() || error.message}`)
    process.exit(1)
  }
}
