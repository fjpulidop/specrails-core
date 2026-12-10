import { EngineError, type HostBlocker, type JsonValue, type Piece, type PieceExecutionContext } from '../contracts.js'
import { parseExpression } from '../expressions.js'
import { CARRIED_RECEIPT_FLAG, CARRY_COMPARE_FLAG_PREFIX, type CarryCompletion } from '../receipt-carry.js'
import type { PieceDependencyProvider } from './ports.js'
import { boundedBlocker } from '../../verification-repair.js'
import { answerText, structuredQuestion } from '../question-options.js'
import { answerEntry, boundedText, historyEntry, idSchema, paramsSchema, positiveInteger, stringSchema, text } from './shared.js'

/** A host blocker committed by `verify` (`output.blocker`) or by a correction role's structured JSON (`output.structured.blocker`). */
function committedBlocker(output: JsonValue | undefined): HostBlocker | undefined {
  if (!output || typeof output !== 'object' || Array.isArray(output)) return undefined
  const structured = output.structured
  return boundedBlocker(output.blocker) ?? (structured && typeof structured === 'object' && !Array.isArray(structured) ? boundedBlocker(structured.blocker) : undefined)
}

/** Typed reasons a recipe may give an `end` node (capability `endStopCode`); a subset of the stop record's codes. */
export const END_STOP_CODES = ['budget_stop', 'scope_decision', 'policy_end', 'recipe_end', 'host_blocker', 'verification_failed', 'budget_exhausted'] as const

export function controlPieces(bindings: PieceDependencyProvider): Piece[] {
  const pieces: Piece[] = [{
    descriptor: { kind: 'condition', paramsSchema: paramsSchema({ expr: { ...stringSchema, minLength: 1, maxLength: 4096 } }, ['expr']), outcomes: ['true', 'false'], effect: 'read', requiresAI: false },
    async execute(params, context) {
      try { return { outcome: parseExpression(text(params.expr)).evaluate(context.state) ? 'true' : 'false' } }
      catch (error) { return { outcome: 'false', output: { error: error instanceof Error ? error.message : String(error) },
        completion: { ok: false, verified: false, reasons: ['condition_error:' + context.frame.nodePath] } } }
    },
  }, {
    descriptor: { kind: 'end', paramsSchema: paramsSchema({ outcome: { enum: ['success', 'failure'] }, requiresVerified: { type: 'boolean' }, reason: stringSchema, exit: idSchema, blockerFrom: idSchema,
      // archiveBinding: opt-in; absent, the node behaves as a Core without these parameters.
      archiveFrom: idSchema, reviewedCandidate: stringSchema,
      // endStopCode: opt-in; the recipe names why this end exists, so no reader has to infer it from the node id.
      stopCode: { enum: [...END_STOP_CODES] } }, ['outcome']), outcomes: [], effect: 'read', requiresAI: false },
    async execute(params, context) {
      const deps = bindings()
      const { candidate, verified } = deps.executionSnapshot(context)
      const direct = verified !== null && candidate !== null && verified.candidateHash === candidate.hash
      // receiptCarry: without a receipt of its own, the archived candidate may stand on a trusted
      // carried receipt. The ledger is re-read here; `$verified` itself is never carried.
      const carried = !direct && candidate !== null ? deps.carriedVerification?.(context) ?? null : null
      const current = direct || carried !== null
      const reasons = typeof params.reason === 'string' && params.reason ? [params.reason] : []
      if (params.requiresVerified && !current) reasons.push('unverified')
      // archiveBinding: the archive bound the reviewed and approved candidate. A success that names
      // its archive node accepts only that archived candidate, or one a later review bound again, so
      // a correction after the archive cannot be delivered on the strength of a verification alone.
      const archive = typeof params.archiveFrom === 'string' ? context.state.$outputs[params.archiveFrom] : undefined
      const archivedHash = archive && typeof archive === 'object' && !Array.isArray(archive) && typeof archive.candidateHash === 'string' ? archive.candidateHash : undefined
      const unreviewed = params.outcome === 'success' && typeof params.archiveFrom === 'string' &&
        !(candidate !== null && (candidate.hash === archivedHash || candidate.hash === params.reviewedCandidate))
      if (unreviewed) reasons.push('unreviewed_after_archive')
      const blocker = typeof params.blockerFrom === 'string' ? committedBlocker(context.state.$outputs[params.blockerFrom]) : undefined
      const comparison = deps.carryComparison?.(context) ?? null
      const evidenceFlags = [...(carried ? [CARRIED_RECEIPT_FLAG] : []), ...(comparison ? [CARRY_COMPARE_FLAG_PREFIX + comparison.result] : [])]
      const completion: CarryCompletion = { ok: params.outcome === 'success' && !(params.requiresVerified && !current) && !unreviewed, verified: current, reasons, ...(blocker ? { blocker } : {}),
        ...(typeof params.stopCode === 'string' ? { stopCode: params.stopCode } : {}),
        // Every shortcut is named: a completion that stands on a carried receipt, or was compared with one, says so.
        ...(evidenceFlags.length ? { evidenceFlags, receiptCarry: { ...(carried ? { carried: { ...carried } } : {}), ...(comparison ? { comparison: { ...comparison } } : {}) } } : {}) }
      return { outcome: text(params.outcome), completion }
    },
  }]
  for (const kind of ['approval', 'question', 'gate'] as const) {
    const field = kind === 'question' ? 'text' : 'reason'
    pieces.push({
      descriptor: { kind, paramsSchema: paramsSchema({ [field]: { ...stringSchema, minLength: 1 }, bindCandidate: { type: 'boolean' }, enabled: { type: 'boolean' },
        // questionOptions: a question may offer choices (static, or the structured questionOptions/recommendedOption of an earlier node).
        ...(kind === 'question' ? { asker: idSchema, why: { type: 'string', maxLength: 600 }, options: { type: 'array', maxItems: 6, items: { type: 'object' } }, recommended: { type: 'string', maxLength: 40 },
          endsRun: { type: 'array', maxItems: 6, items: { type: 'string', maxLength: 40 } }, optionsFrom: idSchema } : {}) }, [field]), outcomes: ['next'], effect: 'read', requiresAI: false },
      async execute(params, context) {
        const memo = bindings().memo(context)
        const bound = params.bindCandidate ? memo.get('approval-candidate') ?? bindings().executionSnapshot(context).candidate?.hash ?? null : undefined
        if (params.bindCandidate && memo.get('approval-candidate') === undefined) memo.set('approval-candidate', bound!)
        // questionOptions: an approval says it can be rejected with a reason (`--reject`); a gate cannot.
        const asked = kind === 'question' ? questionFields(params, context) : { prompt: text(params[field]), ...(kind === 'approval' ? { rejectable: true } : {}) }
        const request = { kind, ...asked, nodePath: context.frame.nodePath, scopeId: context.frame.scope.id, attemptId: context.frame.attemptId }
        const response = kind === 'approval' && params.enabled === false ? { approved: true } : context.interrupt(request)
        // A question's answer also enters the history, so a later turn's {{history.text}} sees it.
        return { outcome: 'next', output: { response, ...(params.bindCandidate ? { candidateHash: bound! } : {}) },
          ...(kind === 'question' ? questionRecord(context, text(params.text), chosenAnswer(response, request as unknown as JsonValue), response) : {}) }
      },
    })
  }
  return pieces
}

/** A question's answer for `$answers` (with what was asked, for later role turns) and for the history. */
function questionRecord(context: PieceExecutionContext, question: string, answer: string, response: JsonValue) {
  return { answers: [answerEntry(context, response, 0, { question: boundedText(question, 4000), answer: boundedText(answer, 4000) })],
    history: [historyEntry(context, `Human question: ${question}\nHuman answer:\n${answer}`)] }
}

/** The recorded answer: unchanged JSON for a free answer, the chosen option spelled out (questionOptions) otherwise. */
function chosenAnswer(response: JsonValue, request: JsonValue): string {
  const chosen = response && typeof response === 'object' && !Array.isArray(response) && typeof response.optionId === 'string'
  return chosen ? answerText(response, request) : JSON.stringify(response)
}

/** A question node's structured fields: static params, or the questionOptions/recommendedOption an earlier node's structured output proposed. */
function questionFields(params: Record<string, JsonValue>, context: PieceExecutionContext) {
  const from = typeof params.optionsFrom === 'string' ? context.state.$outputs[params.optionsFrom] : undefined
  const structured = from && typeof from === 'object' && !Array.isArray(from) && from.structured && typeof from.structured === 'object' && !Array.isArray(from.structured) ? from.structured : undefined
  const proposed = Array.isArray(structured?.questionOptions) ? structured.questionOptions : undefined
  return structuredQuestion({ text: text(params.text), asker: params.asker, why: params.why ?? structured?.questionWhy,
    options: proposed ?? params.options, recommended: (proposed ? structured?.recommendedOption : undefined) ?? params.recommended, endsRun: params.endsRun })
}

/** Composition kinds are compiled as actual child graphs, never ordinary opaque calls. */
export function compositionPieces(): Piece[] {
  const execute = async (_params: unknown, _context: PieceExecutionContext): Promise<never> => { throw new EngineError('composition_required', 'Composition pieces require a compiled child graph') }
  const getEffect = (): never => { throw new EngineError('composition_required', 'Composition effects require the compiled component body') }
  return [
    { descriptor: { kind: 'component', paramsSchema: paramsSchema({ ref: idSchema, inputs: { type: 'object', additionalProperties: stringSchema } }, ['ref']), outcomes: ['next', 'failed'], effect: 'derived', requiresAI: false }, execute, getEffect },
    { descriptor: { kind: 'map', paramsSchema: paramsSchema({ over: { oneOf: [{ enum: ['tickets', 'repositories'] }, paramsSchema({ outputsOf: idSchema, path: stringSchema }, ['outputsOf', 'path'])] }, body: idSchema, concurrency: { ...positiveInteger, maximum: 8 } }, ['over', 'body']), outcomes: ['next'], effect: 'derived', requiresAI: false }, execute, getEffect },
    { descriptor: { kind: 'implementation', paramsSchema: paramsSchema({ attempts: { ...positiveInteger, maximum: 100 }, approvalBeforeArchive: { type: 'boolean' }, reviewPolicy: paramsSchema({ minScore: { type: 'number', minimum: 0, maximum: 100 }, aspects: { type: 'object', additionalProperties: { type: 'number', minimum: 0, maximum: 100 } } }) }), outcomes: ['next', 'rejected', 'failed'], effect: 'write', requiresAI: true }, execute },
    { descriptor: { kind: 'join', paramsSchema: paramsSchema({ reduce: { enum: ['collect', 'all-ok', 'any-ok'] } }, ['reduce']), outcomes: ['next', 'fail'], effect: 'read', requiresAI: false }, execute },
  ]
}
