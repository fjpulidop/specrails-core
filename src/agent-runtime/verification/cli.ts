/**
 * `specrails-core runtime verify --stdin [--baseline | --identify]`: host verification for a
 * caller in another process. The request arrives as one JSON document on stdin;
 * progress and the outcome leave as JSON lines on stdout:
 *
 *   {"type":"verification-progress","line":"…"}        any number of them
 *   {"type":"verification-result","outcome":{…}}       the last line (or "verification-baseline")
 *
 * `--identify` runs nothing: it answers {"type":"verification-candidate","candidateHash":"…"},
 * the identity of the content a verification would run on, so a caller can tell
 * whether a result it holds still describes the checkouts.
 *
 * A failing check is an outcome, not an error: the exit code is 0 whenever the
 * verification ran. SIGTERM or SIGINT cancels it and the outcome says so.
 */
import type { FlakeHistory } from '../verification-flake.js'
import { hostCandidateHash, measureHostBaseline, verifyOnHost, type HostVerificationRequest } from './host-verification.js'

type WireRequest = Omit<HostVerificationRequest, 'signal' | 'onProgress' | 'flakeHistory'> & { flakeHistory?: Record<string, FlakeHistory> }

function wireRequest(value: unknown): WireRequest {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Verification needs a JSON request on stdin')
  const request = value as WireRequest
  if (!request.workspace || typeof request.workspace !== 'object' || typeof request.workspace.id !== 'string' || typeof request.workspace.stateRoot !== 'string' || !Array.isArray(request.workspace.repositories)) {
    throw new Error('Verification needs workspace: { id, stateRoot, repositories }')
  }
  if (request.flakeHistory !== undefined && (!request.flakeHistory || typeof request.flakeHistory !== 'object' || Array.isArray(request.flakeHistory))) throw new Error('flakeHistory must be an object keyed by command')
  return request
}

export async function runVerifyCommand(flags: Record<string, string | boolean>, readStdin: () => Promise<unknown>, emit: (value: unknown) => void): Promise<number> {
  if (flags.stdin !== true || Object.keys(flags).some(key => !['stdin', 'baseline', 'identify'].includes(key))) throw new Error('verify takes --stdin and, optionally, --baseline or --identify')
  for (const flag of ['baseline', 'identify']) if (flags[flag] !== undefined && flags[flag] !== true) throw new Error(`--${flag} is a boolean flag`)
  if (flags.baseline === true && flags.identify === true) throw new Error('Use --baseline or --identify, not both')
  const { flakeHistory: known, ...request } = wireRequest(await readStdin())
  if (flags.identify === true) { emit({ type: 'verification-candidate', candidateHash: hostCandidateHash(request.workspace) }); return 0 }
  const controller = new AbortController(), abort = (): void => controller.abort()
  process.on('SIGINT', abort); process.on('SIGTERM', abort)
  // The caller owns the project's record of flaky checks: it hands in what it knows and gets back what changed.
  const histories = new Map<string, FlakeHistory>(Object.entries(known ?? {})), changed: Record<string, FlakeHistory> = {}
  const shared: HostVerificationRequest = { ...request, signal: controller.signal, onProgress: line => emit({ type: 'verification-progress', line }),
    flakeHistory: { get: key => histories.get(key), put: (key, history) => { histories.set(key, history); changed[key] = history } } }
  try {
    if (flags.baseline === true) emit({ type: 'verification-baseline', outcome: await measureHostBaseline(shared) })
    else emit({ type: 'verification-result', outcome: await verifyOnHost(shared), ...(Object.keys(changed).length ? { flakeHistory: changed } : {}) })
    return 0
  } finally { process.off('SIGINT', abort); process.off('SIGTERM', abort) }
}
