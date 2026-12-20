const REVIEW_ASPECTS = ['type_correctness', 'pattern_adherence', 'test_coverage', 'security', 'architectural_alignment'] as const
const CLARIFICATIONS_SCHEMA = { type: 'array', maxItems: 5, items: { type: 'object', additionalProperties: false, required: ['question', 'impact'], properties: { question: { type: 'string' }, impact: { type: 'string', enum: ['high', 'low'] }, default: { type: 'string' } } } }
const REVIEW_BRIEF_SCHEMA = { type: 'object', additionalProperties: false, required: ['summary'], properties: { summary: { type: 'string' }, risks: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['area'], properties: { area: { type: 'string' }, note: { type: 'string' } } } } } }

// The structured replies the removed recipe roles asked for: realistic, nested schemas to test the Codex adaptation with.

const stringArray = { type: 'array', items: { type: 'string' } }
export const ARCHITECT_OUTPUT_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['confidence'],
  properties: {
    confidence: { type: 'string', enum: ['high', 'medium', 'low'] },
    planningDepth: { type: 'string', enum: ['focused', 'full'] },
    planningReason: { type: 'string', minLength: 1, maxLength: 2000 },
    referencePatterns: { ...stringArray, maxItems: 20, items: { type: 'string', minLength: 1, maxLength: 1000 } },
    riskFlags: { ...stringArray, maxItems: 20, items: { type: 'string', minLength: 1, maxLength: 1000 } },
    question: { type: 'string', description: 'Only with low confidence: the single question whose answer decides the design.' },
    clarifications: CLARIFICATIONS_SCHEMA,
    verification: { type: 'array', maxItems: 100, items: { type: 'object', additionalProperties: false, required: ['repositoryId', 'command', 'args'], properties: { repositoryId: { type: 'string' }, command: { type: 'string' }, args: stringArray, cwd: { type: 'string' } } } },
  },
}
export const DEVELOPER_OUTPUT_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['summary', 'files', 'tests', 'verification', 'incomplete'],
  properties: {
    verificationChecks: { type: 'array', maxItems: 20, description: 'Optional additive checks for Core to execute; omit to retain existing checks. No policy or environment overrides.', items: {
      type: 'object', additionalProperties: false, required: ['kind', 'key', 'repositoryId', 'label', 'command', 'args'], properties: {
        kind: { type: 'string', enum: ['command', 'harness'] }, key: { type: 'string', pattern: '^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$' },
        repositoryId: { type: 'string' }, label: { type: 'string', maxLength: 256 }, command: { type: 'string' }, args: stringArray,
        cwd: { type: 'string' }, timeoutMs: { type: 'integer', minimum: 1, maximum: 7200000 }, entrypoint: { type: 'string' },
        files: { type: 'array', minItems: 1, maxItems: 8, items: { type: 'object', additionalProperties: false, required: ['path', 'content'], properties: { path: { type: 'string' }, content: { type: 'string' } } } },
      },
    } },
    summary: { type: 'string', description: 'What was implemented and how, in a few sentences.' },
    files: { ...stringArray, description: 'Repository-relative paths created or modified.' },
    tests: { ...stringArray, description: 'Repository-relative test files added or changed.' },
    verification: { type: 'string', description: 'Which commands you ran and their outcome; "none" when no shell was available.' },
    incomplete: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['task', 'reason'], properties: { task: { type: 'string' }, reason: { type: 'string' } } } },
  },
}
export const REVIEW_OUTPUT_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['approved', 'summary', 'issues', 'score', 'aspects', 'acceptance'],
  properties: {
    approved: { type: 'boolean' },
    summary: { type: 'string' },
    issues: stringArray,
    score: { type: 'number', minimum: 0, maximum: 100 },
    aspects: {
      type: 'object', additionalProperties: false,
      required: [...REVIEW_ASPECTS],
      properties: Object.fromEntries(REVIEW_ASPECTS.map(name => [name, { type: 'number', minimum: 0, maximum: 100 }])),
    },
    acceptance: {
      type: 'object', additionalProperties: false, required: ['criteria', 'checks', 'findings'],
      properties: {
        criteria: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['specId', 'criterionIndex', 'status', 'evidence'], properties: {
          specId: { type: 'string' }, criterionIndex: { type: 'integer', minimum: 0 },
          status: { type: 'string', enum: ['met', 'exception', 'blocked', 'pending'] },
          evidence: { ...stringArray, minItems: 1 },
          exception: { type: 'object', additionalProperties: false, required: ['reason', 'impact', 'material', 'acceptedBy', 'approvalEvidence'], properties: {
            reason: { type: 'string' }, impact: { type: 'string' }, material: { type: 'boolean' }, acceptedBy: { type: 'string', enum: ['reviewer', 'user', 'host'] }, approvalEvidence: { type: 'string' },
          } },
        } } },
        checks: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['name', 'status', 'required', 'evidence', 'scope', 'limitations'], properties: {
          name: { type: 'string' }, status: { type: 'string', enum: ['passed', 'failed', 'unavailable'] }, required: { type: 'boolean' },
          evidence: { ...stringArray, minItems: 1 }, scope: { type: 'string' }, limitations: { type: 'string' },
        } } },
        findings: stringArray,
        findingLocations: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['finding', 'path'], properties: {
          finding: { type: 'integer', minimum: 0 }, path: { type: 'string' }, line: { type: 'integer', minimum: 1 }, endLine: { type: 'integer', minimum: 1 },
        } } },
      },
    },
    brief: REVIEW_BRIEF_SCHEMA,
  },
}
