import { createHash } from 'node:crypto'
import { lstatSync, readdirSync, readFileSync, readlinkSync } from 'node:fs'
import path from 'node:path'
import { isDeterministicProviderFailure, isProviderLimitError, outageRetriesSpent } from '../failure-classification.js'
import { limitStopOf } from '../limit-stop.js'

/**
 * Write-turn recovery (capability `writeTurnRecovery`, node `retry.writes: 'continue'`).
 *
 * A write role-turn that a transient provider failure cut off gets a new attempt of the same node
 * on the tree as it is, instead of ending the run. The partial attempt stays a failed attempt: it
 * never certifies or commits anything, and every gate after the node is unchanged.
 */
export const WRITE_CONTINUE_CODES: readonly string[] = ['provider_unavailable', 'provider_execution_error', 'incomplete_response', 'idle_timeout', 'provider_request_error']

/** Why this attempt is not the first one of its visit. `treeChanged`: something differs from the checkpoint the visit started on. */
export interface WriteTurnContinuation { previousAttempt: number; code: string; treeChanged: boolean }

/**
 * Whether a failed write attempt of an opted-in node may be followed by another one. Everything that
 * is not a listed transient failure keeps its ordinary end: a cancellation, a usage limit (it holds),
 * a sign-in or configuration failure, the total time limit, an invalid reply, a launch failure, and
 * an outage the executor already waited for.
 */
export function writeContinueAllowed(input: { error: unknown; code: string; message: string; attempt: number; maxAttempts: number; retryOn?: readonly string[] }): boolean {
  if (input.attempt >= input.maxAttempts) return false
  const reason = limitStopOf(input.error)?.reason
  // The API executor reports its idle limit under the code `timeout`; the typed reason tells it from the total limit.
  const idle = reason === 'idle_timeout' || reason === 'tool_idle_timeout', code = idle ? 'idle_timeout' : input.code
  if (reason !== undefined && !idle) return false
  // The message is read as a provider CLI's whatever the code, so a limit or a sign-in problem it only words is caught too.
  for (const as of [code, 'provider_execution_error']) if (isDeterministicProviderFailure(as, input.message) || isProviderLimitError(as, input.message)) return false
  if (outageRetriesSpent(code, input.message)) return false
  return WRITE_CONTINUE_CODES.includes(code) && (input.retryOn ?? WRITE_CONTINUE_CODES).includes(code)
}

/** Content digest of files the candidate hash excludes (the OpenSpec change): names, bytes and link texts; never follows a link. */
export function artifactDigest(roots: readonly string[]): string {
  const hash = createHash('sha256')
  const add = (...parts: string[]): void => { hash.update(JSON.stringify(parts) + '\n') }
  const visit = (file: string): void => {
    const stat = lstatSync(file, { throwIfNoEntry: false })
    if (!stat) add(file, 'absent')
    else if (stat.isSymbolicLink()) add(file, 'link', readlinkSync(file))
    else if (stat.isDirectory()) { add(file, 'directory'); for (const name of readdirSync(file).sort()) visit(path.join(file, name)) }
    else if (stat.isFile()) add(file, 'file', createHash('sha256').update(readFileSync(file)).digest('hex'))
    else add(file, 'other')
  }
  for (const root of [...new Set(roots)].sort()) visit(root)
  return hash.digest('hex')
}

/** The task section a continued attempt carries; empty when nothing changed, so the turn is simply run again. */
export function continuationNote(continuation: WriteTurnContinuation | null | undefined): string {
  if (!continuation?.treeChanged) return ''
  return ['', '', '## This turn was interrupted: continue it',
    `An earlier attempt of this same turn (attempt ${continuation.previousAttempt}) was interrupted before it finished (${continuation.code}). Its result was never accepted and its partial edits are in the worktree.`,
    '- First inspect them: run `git status` and `git diff` in every repository in scope (read untracked files too, and any commit it made), and read the current state of the change\'s tasks.',
    '- Then finish the complete task above on top of that work: keep what is right, correct what is wrong and add what is missing. Do not start over, and never reset, stash or discard the tree: it also holds accepted work of earlier turns.',
    '- Never assume any of it is complete. An edited file, a ticked task or a saved progress note of that attempt proves nothing: check it yourself, half-written files included.',
    'Every rule of this turn applies unchanged, including which files you may change.',
  ].join('\n')
}
