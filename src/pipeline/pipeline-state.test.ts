import { createHash } from 'node:crypto'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { manualLivenessClock } from '../agent-runtime/liveness-clock.js'
import { candidateManifest, timeLimitReason, verificationLimitReached, requirementFromDescription, candidateChangedReceipt, diffCandidateManifests, describeModifiedFiles, type CandidateManifest, type VerificationReceipt, verificationWaves, verificationSnapshot, readVerificationEvidence, bindVerificationPlan, recordAcceptance, sanitizeFindingLocations, type AcceptanceReport, applyPreview, checkArchive, fingerprintCandidate, initializePipeline, inspectPipeline, pipelineStateDirectory, preparePreview, runPipelineCli, transitionPipeline, validatePipelineContext, projectCommandEnvironment, activateProjectVirtualEnv, runOnceArguments, producedOwnOutput, packageManagerFallback, verificationEnvironment, verificationInvocation, verifyPipeline, isHostOnlyVerificationKey, verificationScratchRoot, executeVerificationCommand, VERIFICATION_ENVIRONMENT_POLICY, VERIFICATION_HOST_PASSTHROUGH_ENV_KEYS, type PipelineContext, type VerificationRequest } from './pipeline-state.js'

let root: string
let context: PipelineContext
const change = 'shared-filter'
function write(file: string, text: string): void { mkdirSync(path.dirname(file), { recursive: true }); writeFileSync(file, text) }
function artifacts(): string {
  const dir = path.join(context.artifactRoot, 'openspec', 'changes', change)
  write(path.join(dir, 'proposal.md'), '# Requested feature')
  write(path.join(dir, 'design.md'), '# Shared contract')
  write(path.join(dir, 'tasks.md'), '- [ ] 1. Implement shared feature\n')
  write(path.join(dir, 'design-confidence.json'), JSON.stringify({ confidence: 'high' }))
  write(path.join(dir, 'specs', 'filter', 'spec.md'), '# Filter behavior')
  return dir
}
function accepted(): AcceptanceReport {
  return { criteria: context.specs.flatMap(spec => (spec.acceptanceCriteria?.length ? spec.acceptanceCriteria : [spec.description || spec.title]).map((requirement, criterionIndex) => ({ specId: String(spec.id), criterionIndex, requirement, status: 'met' as const, evidence: ['code.js: inspected behavior and executed regression'] }))), checks: [], findings: [] }
}
function score(overall = 95): void {
  recordAcceptance(context, accepted())
  write(path.join(context.artifactRoot, 'openspec', 'changes', change, 'confidence-score.json'), JSON.stringify({
    change, overall, aspects: { type_correctness: 95, pattern_adherence: 95, test_coverage: 95, security: 95, architectural_alignment: 95 },
  }))
}
function request(script = 'process.stdout.write("checked")'): VerificationRequest {
  return { kind: 'full', commands: context.repositories.map((repo) => ({ repositoryId: repo.id, command: process.execPath, args: ['-e', script] })) }
}
async function developed(): Promise<void> {
  initializePipeline(context, change)
  const dir = artifacts()
  transitionPipeline(context, 'architect', 'done')
  write(path.join(dir, 'tasks.md'), '- [x] 1. Implement shared feature\n')
  await verifyPipeline(context, request())
  transitionPipeline(context, 'developer', 'done')
}
// This fixture performs six real Git processes before each test. Windows CI
// can exceed Vitest's default 10s hook timeout under load, independently of
// the 60s testTimeout. Keep the same bounded budget for fixture setup only.
beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), 'core-pipeline-'))
  const repos = ['front', 'back'].map((name) => {
    const dir = path.join(root, name)
    mkdirSync(dir)
    const git = (args: string[]): void => {
      const result = spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8' })
      if (result.status !== 0) throw new Error(result.stderr)
    }
    git(['init', '-q'])
    write(path.join(dir, 'code.js'), 'module.exports = 1\n')
    write(path.join(dir, '.gitignore'), 'build/\n')
    git(['add', '.'])
    git(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'baseline'])
    return { id: name, name, path: dir }
  })
  const workspace = path.join(root, 'workspace')
  mkdirSync(workspace)
  context = { schemaVersion: 1, runId: 'fixture-run', backlogRoot: workspace, artifactRoot: repos[0]!.path, artifactRepositoryId: 'front', repositories: repos, ownership: { git: 'host', backlog: 'host', worktrees: 'host' }, specs: [{ id: 1, title: 'Shared filter', description: 'Changes Front and Back', repositoryIds: ['front', 'back'] }] }
}, 60_000)
afterEach(() => { rmSync(root, { recursive: true, force: true }) })

describe('pipeline runtime journal and verification receipts', () => {
  it('freezes context and resumes the same journal without resetting completed work', () => {
    initializePipeline(context, change)
    artifacts()
    transitionPipeline(context, 'architect', 'done')
    expect(initializePipeline(context, change).phases.architect.status).toBe('done')
    expect(inspectPipeline(context).resumePhase).toBe('developer')
    expect(() => initializePipeline({ ...context, specs: [{ ...context.specs[0]!, description: 'Changed after launch' }] }, change)).toThrow('frozen')
    expect(() => initializePipeline(context, 'different-change')).toThrow('another change')
    expect(() => validatePipelineContext({ ...context, runId: '../escape' })).toThrow()
    expect(() => validatePipelineContext({ ...context, artifactRepositoryId: 'back' })).toThrow('artifactRoot')
  })

  it('ignores untracked dependency trees and coverage output so a test run cannot move the fingerprint', () => {
    const state = initializePipeline(context, change)
    const original = fingerprintCandidate(state)
    const repo = context.repositories[1]!.path
    write(path.join(repo, 'coverage', 'lcov.info'), 'TN:')
    write(path.join(repo, 'node_modules', 'jest', 'index.js'), 'module.exports = 1')
    write(path.join(repo, 'src', '__pycache__', 'x.pyc'), '')
    expect(fingerprintCandidate(state)).toBe(original)
    write(path.join(repo, 'src', 'coverage-report.ts'), 'export const x = 1')
    expect(fingerprintCandidate(state)).not.toBe(original)
  })

  it('fingerprints a git submodule by the commit it points at, initialized or not', () => {
    // A repository with a submodule failed every run at once: "Candidate contains a directory
    // entry or unsupported file: vendor/sublib".
    const repo = context.repositories[1]!.path
    const git = (cwd: string, args: string[]): string => {
      const result = spawnSync('git', ['-c', 'protocol.file.allow=always', '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-C', cwd, ...args], { encoding: 'utf8' })
      if (result.status !== 0) throw new Error(result.stderr)
      return result.stdout
    }
    const lib = path.join(root, 'sublib')
    mkdirSync(lib)
    git(lib, ['init', '-q'])
    write(path.join(lib, 'util.js'), 'module.exports = 2\n')
    git(lib, ['add', '.'])
    git(lib, ['commit', '-qm', 'lib'])
    git(repo, ['submodule', 'add', '-q', lib, 'vendor/sublib'])
    git(repo, ['commit', '-qm', 'submodule'])
    const state = initializePipeline(context, change)
    const original = fingerprintCandidate(state)
    const entry = candidateManifest(state).repositories[1]!.files.find(([file]) => file === 'vendor/sublib')
    expect(entry?.[1]).toBe('gitlink:' + git(lib, ['rev-parse', 'HEAD']).trim())
    // Moving the submodule to another commit is a change of the candidate.
    write(path.join(repo, 'vendor', 'sublib', 'util.js'), 'module.exports = 3\n')
    git(path.join(repo, 'vendor', 'sublib'), ['commit', '-qam', 'bump'])
    expect(fingerprintCandidate(state)).not.toBe(original)
    // An uninitialized submodule (an empty directory) uses the index pointer.
    rmSync(path.join(repo, 'vendor', 'sublib'), { recursive: true, force: true })
    mkdirSync(path.join(repo, 'vendor', 'sublib'))
    expect(() => fingerprintCandidate(state)).not.toThrow()
  })

  it('hashes untracked additions and tracked deletions while excluding only owned lifecycle artifacts', () => {
    const state = initializePipeline(context, change)
    const original = fingerprintCandidate(state)
    artifacts()
    expect(fingerprintCandidate(state)).toBe(original)
    write(path.join(context.repositories[1]!.path, 'new.js'), 'new feature')
    expect(fingerprintCandidate(state)).not.toBe(original)
    rmSync(path.join(context.repositories[1]!.path, 'new.js'))
    rmSync(path.join(context.repositories[1]!.path, 'code.js'))
    expect(fingerprintCandidate(state)).not.toBe(original)
    write(path.join(context.repositories[1]!.path, 'code.js'), 'module.exports = 1\n')
    write(path.join(context.artifactRoot, 'openspec', 'changes', 'unrelated-change', 'spec.md'), 'not owned')
    expect(fingerprintCandidate(state)).not.toBe(original)
  })

  it('executes real commands in every selected repository and retains their exits', async () => {
    initializePipeline(context, change)
    const receipt = await verifyPipeline(context, request('const fs=require("fs"); if(!fs.readFileSync("code.js","utf8").includes("1")) process.exit(7); process.stdout.write("actual check")'))
    expect(receipt.valid).toBe(true)
    expect(receipt.commands.map((command) => command.cwd)).toEqual(context.repositories.map((repo) => realpathSync(repo.path)))
    expect(receipt.commands.every((command) => command.output === 'actual check' && command.exitCode === 0)).toBe(true)
    expect(inspectPipeline(context).verification.valid).toBe(true)
    await expect(verifyPipeline(context, { kind: 'full', commands: request().commands.slice(0, 1) })).rejects.toThrow('every selected')
    const failed = await verifyPipeline(context, request('process.stderr.write("real failure"); process.exit(7)'))
    expect(failed.valid).toBe(false)
    expect(failed.commands[0]).toMatchObject({ exitCode: 7, output: 'real failure' })
    expect(inspectPipeline(context).verification.valid).toBe(false)
  })

  it('keeps receipts valid after automatic memory writes but tracks skills, settings and committed memory', async () => {
    initializePipeline(context, change)
    await verifyPipeline(context, request())
    for (const repo of context.repositories) {
      for (const provider of ['.claude', '.codex', '.gemini', '.kimi-code', '.specrails']) {
        write(path.join(repo.path, provider, 'agent-memory', 'custom-reviewer', 'MEMORY.md'), 'Review notes after verification')
      }
    }
    expect(inspectPipeline(context).verification.valid).toBe(true)
    for (const file of ['.claude/settings.json', '.claude/skills/check/SKILL.md', '.claude/agent-memory-extra/note.md']) {
      const target = path.join(context.artifactRoot, file)
      write(target, 'candidate input')
      expect(inspectPipeline(context).verification.reasons).toContain('Candidate files changed')
      rmSync(target)
    }
    const memory = '.claude/agent-memory/custom-reviewer/MEMORY.md'
    const result = spawnSync('git', ['-C', context.artifactRoot, 'add', memory], { encoding: 'utf8' })
    expect(result.status, result.stderr).toBe(0)
    expect(inspectPipeline(context).verification.reasons).toContain('Candidate files changed')
    await verifyPipeline(context, request())
    write(path.join(context.artifactRoot, memory), 'Changed tracked memory')
    expect(inspectPipeline(context).verification.reasons).toContain('Candidate files changed')
  })

  it('does not overwrite a valid full receipt with narrower scoped checks', async () => {
    initializePipeline(context, change)
    const full = await verifyPipeline(context, request())
    await verifyPipeline(context, { kind: 'scoped', commands: request().commands.slice(0, 1) })
    expect(inspectPipeline(context).verification.receipt?.id).toBe(full.id)
    write(path.join(context.artifactRoot, 'code.js'), 'module.exports = 2\n')
    expect(inspectPipeline(context).verification).toMatchObject({ valid: false, reasons: ['Candidate files changed'] })
  })

  it('binds explicit environment overrides without persisting their secret values', async () => {
    initializePipeline(context, change)
    const checks = request()
    for (const command of checks.commands) command.env = { CI: 'receipt-specific', PIPELINE_TEST_SECRET: 'do-not-persist-this' }
    const receipt = await verifyPipeline(context, checks)
    expect(receipt.valid).toBe(true)
    expect(inspectPipeline(context).verification.valid).toBe(true)
    const persisted = readFileSync(path.join(pipelineStateDirectory(context), 'receipts', receipt.id + '.json'), 'utf8')
    expect(persisted).not.toContain('do-not-persist-this')
    expect(receipt.commands[0]!.environmentOverridesHash).toMatch(/^[a-f0-9]{64}$/)
  })

  it('rejects a green command which changed the verified candidate', async () => {
    initializePipeline(context, change)
    const receipt = await verifyPipeline(context, request('require("fs").writeFileSync("code.js","changed during checks")'))
    expect(receipt.commands.every((command) => command.exitCode === 0)).toBe(true)
    expect(receipt).toMatchObject({ valid: false, reason: 'Verification commands modified 2 candidate files: code.js, code.js',
      selfMutation: { files: [{ repositoryId: 'back', path: 'code.js', change: 'modified' }, { repositoryId: 'front', path: 'code.js', change: 'modified' }],
        commands: [{ repositoryId: 'front', label: expect.stringContaining(process.execPath) }, { repositoryId: 'back', label: expect.stringContaining(process.execPath) }] } })
  })

  it('names a tracked file a lint pre-step regenerates, but not ignored, generated-output or excluded scope paths', async () => {
    initializePipeline(context, change)
    const front = { repositoryId: 'front', command: process.execPath }
    const regenerate = 'const fs=require("fs");fs.mkdirSync("eslint-config",{recursive:true});fs.writeFileSync("eslint-config/styled-component-mappings.js","regenerated")'
    write(path.join(context.repositories[0]!.path, 'eslint-config', 'styled-component-mappings.js'), 'committed')
    spawnSync('git', ['-C', context.repositories[0]!.path, 'add', '.'])
    const receipt = await verifyPipeline(context, { kind: 'scoped', commands: [{ ...front, args: ['-e', regenerate], label: 'yarn test' }] })
    expect(receipt.commands[0]!.exitCode).toBe(0)
    expect(receipt).toMatchObject({ valid: false, reason: 'Verification commands modified 1 candidate file: eslint-config/styled-component-mappings.js',
      selfMutation: { files: [{ repositoryId: 'front', path: 'eslint-config/styled-component-mappings.js', change: 'modified' }], commands: [{ repositoryId: 'front', label: 'yarn test' }] } })
    const outputs = 'const fs=require("fs");for(const d of ["coverage","build",' + JSON.stringify('openspec/changes/' + change) + '])fs.mkdirSync(d,{recursive:true});fs.writeFileSync("coverage/lcov.info","TN:");fs.writeFileSync("build/out.js","x");fs.writeFileSync(' + JSON.stringify('openspec/changes/' + change + '/notes.md') + ',"owned")'
    const clean = await verifyPipeline(context, { kind: 'scoped', commands: [{ ...front, args: ['-e', outputs] }] })
    expect(clean.valid).toBe(true)
    expect(clean).not.toHaveProperty('selfMutation')
  })

  it('keeps completed development reusable when a blocked reviewer resumes', async () => {
    await developed()
    transitionPipeline(context, 'reviewer', 'blocked', 'Need missing regression')
    expect(inspectPipeline(context).resumePhase).toBe('reviewer')
    transitionPipeline(context, 'reviewer', 'running')
    score()
    transitionPipeline(context, 'reviewer', 'done')
    expect(inspectPipeline(context).phases.reviewer.reason).toBeUndefined()
    expect(inspectPipeline(context).resumePhase).toBe('archive')
  })

  it('reopens blocked design rather than permanently skipping implementation', () => {
    initializePipeline(context, change)
    artifacts()
    transitionPipeline(context, 'architect', 'blocked', 'Clarify API')
    expect(inspectPipeline(context).resumePhase).toBe('architect')
    transitionPipeline(context, 'architect', 'running')
    transitionPipeline(context, 'architect', 'done')
    expect(inspectPipeline(context).resumePhase).toBe('developer')
    expect(() => transitionPipeline(context, 'developer', 'skipped')).toThrow('Only host-owned')
  })

  it('requires confidence before approving archive, then preserves verification through owned archive moves', async () => {
    await developed()
    expect(() => transitionPipeline(context, 'reviewer', 'done')).toThrow('confidence-score')
    score(40)
    expect(() => transitionPipeline(context, 'reviewer', 'done')).toThrow('does not pass')
    score()
    transitionPipeline(context, 'reviewer', 'done')
    checkArchive(context)
    const destination = path.join(context.artifactRoot, 'openspec', 'changes', 'archive', '2026-09-06-' + change)
    mkdirSync(path.dirname(destination), { recursive: true })
    renameSync(path.join(context.artifactRoot, 'openspec', 'changes', change), destination)
    write(path.join(context.artifactRoot, 'openspec', 'specs', 'filter', 'spec.md'), '# Filter behavior')
    transitionPipeline(context, 'archive', 'done')
    expect(inspectPipeline(context).verification.valid).toBe(true)
    expect(() => transitionPipeline(context, 'ship', 'done')).toThrow('Host owns')
    transitionPipeline(context, 'ship', 'skipped')
    transitionPipeline(context, 'ci', 'skipped')
    expect(inspectPipeline(context).resumePhase).toBeNull()
  })

  it('cannot certify an archive that bypassed its final approval', async () => {
    await developed()
    score()
    transitionPipeline(context, 'reviewer', 'done')
    const destination = path.join(context.artifactRoot, 'openspec', 'changes', 'archive', '2026-09-06-' + change)
    mkdirSync(path.dirname(destination), { recursive: true })
    renameSync(path.join(context.artifactRoot, 'openspec', 'changes', change), destination)
    expect(() => transitionPipeline(context, 'archive', 'done')).toThrow('not authorized')
  })

  it('validates the actual applied preview and refuses stale-base overwrites', async () => {
    initializePipeline(context, change)
    const source = path.join(context.backlogRoot, 'preview-code')
    write(source, 'module.exports = 2\n')
    preparePreview(context, { files: [{ repositoryId: 'front', path: 'code.js', operation: 'write', sourcePath: source }] })
    write(path.join(context.repositories[1]!.path, 'new.js'), 'external edit')
    await expect(applyPreview(context, request())).rejects.toThrow('Preview base changed')
    expect(readFileSync(path.join(context.artifactRoot, 'code.js'), 'utf8')).toContain('1')
    rmSync(path.join(context.repositories[1]!.path, 'new.js'))
    const checks = request()
    checks.commands[0]!.args = ['-e', 'if(require("./code.js")!==2) process.exit(9)']
    const receipt = await applyPreview(context, checks)
    expect(receipt.valid).toBe(true)
    expect(readFileSync(path.join(context.artifactRoot, 'code.js'), 'utf8')).toContain('2')
  })

  it('rejects preview targets outside a repository and reports failed applied checks honestly', async () => {
    initializePipeline(context, change)
    const source = path.join(context.backlogRoot, 'preview-code')
    write(source, 'module.exports = 3\n')
    expect(() => preparePreview(context, { files: [{ repositoryId: 'front', path: '../escape', operation: 'write', sourcePath: source }] })).toThrow('escapes')
    preparePreview(context, { files: [{ repositoryId: 'front', path: 'code.js', operation: 'write', sourcePath: source }] })
    const receipt = await applyPreview(context, request('process.exit(8)'))
    expect(receipt.valid).toBe(false)
    expect(inspectPipeline(context).verification.valid).toBe(false)
    expect(readFileSync(path.join(context.artifactRoot, 'code.js'), 'utf8')).toContain('3')
  })
})

describe('pipeline boundary regressions', () => {
  it('invalidates a full pass after a failing scoped check on unchanged code', async () => {
    await developed()
    score()
    transitionPipeline(context, 'reviewer', 'done')
    const full = inspectPipeline(context).verification.receipt!.id
    const failure = await verifyPipeline(context, { kind: 'scoped', commands: [{ ...request().commands[0]!, args: ['-e', 'process.exit(7)'] }] })
    expect(failure.valid).toBe(false)
    expect(inspectPipeline(context).verification.valid).toBe(false)
    expect(inspectPipeline(context).verification.receipt!.id).not.toBe(full)
    expect(() => checkArchive(context)).toThrow('Archive blocked')
    await verifyPipeline(context, request())
    expect(() => checkArchive(context)).toThrow('No acceptance evidence')
    score(); transitionPipeline(context, 'reviewer', 'done')
    expect(checkArchive(context).archiveApproval).toBeDefined()
  })

  it('keeps fingerprints independent of provider Git exclusions while tracking real additions', async () => {
    initializePipeline(context, change)
    const ignoredByProvider = path.join(context.artifactRoot, 'provider-hidden.js')
    write(ignoredByProvider, 'module.exports = 3')
    const exclude = path.join(root, 'provider-git-excludes')
    write(exclude, 'provider-hidden.js\n')
    vi.stubEnv('GIT_CONFIG_COUNT', '1')
    vi.stubEnv('GIT_CONFIG_KEY_0', 'core.excludesFile')
    vi.stubEnv('GIT_CONFIG_VALUE_0', exclude)
    const before = fingerprintCandidate(initializePipeline(context, change))
    await verifyPipeline(context, request())
    vi.unstubAllEnvs()
    expect(fingerprintCandidate(initializePipeline(context, change))).toBe(before)
    // Fingerprints do not hide source through incidental Git config; command
    // environment differences still require fresh verification conservatively.
    expect(inspectPipeline(context).verification.reasons.join(';')).toContain('environment changed')
    write(ignoredByProvider, 'module.exports = 4')
    expect(fingerprintCandidate(initializePipeline(context, change))).not.toBe(before)
  })

  it('blocks changed architecture confidence before developer/reviewer admission', async () => {
    await developed()
    write(path.join(context.artifactRoot, 'openspec', 'changes', change, 'design-confidence.json'), JSON.stringify({ confidence: 'low' }))
    score()
    await verifyPipeline(context, request())
    expect(inspectPipeline(context).resumePhase).toBe('architect')
    expect(() => transitionPipeline(context, 'reviewer', 'done')).toThrow('Design confidence')
  })

  it('rejects dangling symlink preview and journal write paths', () => {
    initializePipeline(context, change)
    const source = path.join(context.backlogRoot, 'preview-source')
    write(source, 'proposal')
    const outside = path.join(root, 'outside-not-created')
    symlinkSync(outside, path.join(context.artifactRoot, 'dangling'))
    expect(() => preparePreview(context, { files: [{ repositoryId: 'front', path: 'dangling', operation: 'write', sourcePath: source }] })).toThrow('symlink')
    const other = { ...context, runId: 'other-run' }
    symlinkSync(path.join(root, 'missing-journal'), pipelineStateDirectory(other))
    expect(() => initializePipeline(other, change)).toThrow('symlink')
    expect(existsSync(outside)).toBe(false)
  })

  it('validates an apply request before changing candidate files', async () => {
    initializePipeline(context, change)
    const source = path.join(context.backlogRoot, 'preview-source')
    write(source, 'replacement')
    preparePreview(context, { files: [{ repositoryId: 'front', path: 'code.js', operation: 'write', sourcePath: source }] })
    await expect(applyPreview(context, { kind: 'full', commands: [] })).rejects.toThrow('structured commands')
    expect(readFileSync(path.join(context.artifactRoot, 'code.js'), 'utf8')).toContain('module.exports = 1')
  })

  it('freezes standalone tickets and resumes same-change identity without rereading backlog', async () => {
    const originalCwd = process.cwd()
    const output = vi.spyOn(console, 'log').mockImplementation(() => {})
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.stubEnv('SPECRAILS_EXECUTION_CONTEXT', '')
    vi.stubEnv('SPECRAILS_REPO_DIR', context.artifactRoot)
    process.chdir(context.backlogRoot)
    try {
      const backlog = path.join(context.backlogRoot, '.specrails', 'local-tickets.json')
      write(backlog, JSON.stringify({ tickets: { '17': { id: 17, title: 'Original', description: 'Frozen acceptance' } } }))
      expect(await runPipelineCli(['init', '--change', change, '--tickets', '17'])).toBe(0)
      const pointer = path.join(context.backlogRoot, '.specrails', 'pipeline-context.json')
      const first = JSON.parse(readFileSync(pointer, 'utf8')) as PipelineContext
      expect(first.specs).toEqual([{ id: 17, title: 'Original', description: 'Frozen acceptance' }])
      write(backlog, JSON.stringify({ tickets: {} }))
      expect(await runPipelineCli(['init', '--change', change, '--tickets', '17'])).toBe(0)
      expect(JSON.parse(readFileSync(pointer, 'utf8')).runId).toBe(first.runId)
      expect(inspectPipeline(first).context.specs[0]!.title).toBe('Original')
      expect(await runPipelineCli(['init', '--change', 'another', '--tickets', '99'])).toBe(1)
      expect(errors).toHaveBeenCalled()
    } finally {
      process.chdir(originalCwd)
      output.mockRestore()
      errors.mockRestore()
      vi.unstubAllEnvs()
    }
  })

  it('resumes review rather than development after a reviewer repair is verified', async () => {
    await developed()
    transitionPipeline(context, 'reviewer', 'running')
    write(path.join(context.artifactRoot, 'code.js'), 'module.exports = 2\n')
    await verifyPipeline(context, request())
    score()
    transitionPipeline(context, 'reviewer', 'done')
    expect(inspectPipeline(context).resumePhase).toBe('archive')
    expect(checkArchive(context).archiveApproval).toBeDefined()
  })
})


describe('pipeline final admission regressions', () => {
  it('returns to review when its receipt environment becomes stale before archive', async () => {
    await developed()
    score()
    transitionPipeline(context, 'reviewer', 'done')
    expect(inspectPipeline(context).resumePhase).toBe('archive')
    vi.stubEnv('NODE_ENV', 'receipt-environment-changed')
    try {
      expect(inspectPipeline(context).verification.valid).toBe(false)
      expect(inspectPipeline(context).resumePhase).toBe('reviewer')
      expect(() => checkArchive(context)).toThrow('environment changed')
    } finally { vi.unstubAllEnvs() }
  })

  it('cannot approve architecture without a delta spec', () => {
    initializePipeline(context, change)
    const dir = artifacts()
    rmSync(path.join(dir, 'specs'), { recursive: true })
    expect(() => transitionPipeline(context, 'architect', 'done')).toThrow('delta specs')
  })

  it('uses explicit Windows shim quoting and does not reinterpret structured args', () => {
    expect(verificationInvocation('npm.cmd', ['test', '--', 'test file.ts'], 'C:/repo', 'win32', {})).toEqual({
      command: 'cmd.exe', args: ['/d', '/s', '/c', '\"\"npm.cmd\" \"test\" \"--\" \"test file.ts\"\"'], windowsVerbatimArguments: true,
    })
    expect(() => verificationInvocation('npm.cmd', ['test & echo changed'], 'C:/repo', 'win32', {})).toThrow('underlying executable')
    expect(verificationInvocation('node.exe', ['-e', 'process.exit(0)'], 'C:/repo', 'win32', {})).toEqual({ command: 'node.exe', args: ['-e', 'process.exit(0)'] })
    expect(verificationInvocation('npm', ['test'], '/repo', 'linux', {})).toEqual({ command: 'npm', args: ['test'] })
  })

  it('passes an explicit Windows shell line to cmd verbatim', () => {
    const line = '"C:\\Program Files\\node.exe" -e "process.exit(require(\'./v.cjs\')===2?0:1)"'
    expect(verificationInvocation('C:\\Windows\\system32\\cmd.exe', ['/d', '/s', '/c', line], 'C:/repo', 'win32', {})).toEqual({
      command: 'C:\\Windows\\system32\\cmd.exe', args: ['/d', '/s', '/c', '"' + line + '"'], windowsVerbatimArguments: true,
    })
    expect(verificationInvocation('cmd.exe', ['/d', '/s', '/c', 'echo a & echo b'], 'C:/repo', 'win32', {})).toMatchObject({ args: ['/d', '/s', '/c', '"echo a & echo b"'], windowsVerbatimArguments: true })
    // Anything other than the exact shell-line form keeps structured argv.
    expect(verificationInvocation('cmd.exe', ['/c', 'dir'], 'C:/repo', 'win32', {})).toEqual({ command: 'cmd.exe', args: ['/c', 'dir'] })
    expect(verificationInvocation('/bin/sh', ['-c', 'echo "a"'], '/repo', 'linux', {})).toEqual({ command: '/bin/sh', args: ['-c', 'echo "a"'] })
  })
})


describe('linked verification inputs', () => {
  it('invalidates receipt when an external symlinked input changes', async () => {
    initializePipeline(context, change)
    const external = path.join(root, 'external-config')
    write(external, 'good')
    symlinkSync(external, path.join(context.artifactRoot, 'config.txt'))
    const checks = request()
    checks.commands[0]!.args = ['-e', 'if(require("fs").readFileSync("config.txt","utf8")!=="good")process.exit(8)']
    await verifyPipeline(context, checks)
    expect(inspectPipeline(context).verification.valid).toBe(true)
    write(external, 'bad')
    expect(inspectPipeline(context).verification.valid).toBe(false)
  })

  it('hashes ordinary linked framework directories and fails closed on cycles', async () => {
    initializePipeline(context, change)
    const external = path.join(root, 'framework')
    write(path.join(external, 'skills', 'role.md'), 'first role')
    symlinkSync(external, path.join(context.artifactRoot, '.kimi-code'))
    await verifyPipeline(context, request())
    expect(inspectPipeline(context).verification.valid).toBe(true)
    write(path.join(external, 'skills', 'role.md'), 'changed role')
    expect(inspectPipeline(context).verification.valid).toBe(false)
    symlinkSync(external, path.join(external, 'cycle'))
    expect(() => inspectPipeline(context)).toThrow('cyclic')
    rmSync(path.join(external, 'cycle'))
    symlinkSync(path.join(root, 'missing'), path.join(external, 'dangling'))
    expect(() => inspectPipeline(context)).toThrow('dangling')
  })
})


describe('owned journal artifact paths', () => {
  it('refuses redirected preview and receipt subdirectories', async () => {
    initializePipeline(context, change)
    const outside = path.join(root, 'outside-artifacts')
    mkdirSync(outside)
    const source = path.join(context.backlogRoot, 'preview-source')
    write(source, 'proposal')
    symlinkSync(outside, path.join(pipelineStateDirectory(context), 'preview'))
    expect(() => preparePreview(context, { files: [{ repositoryId: 'front', path: 'code.js', operation: 'write', sourcePath: source }] })).toThrow('symlink')
    expect(existsSync(path.join(outside, '0'))).toBe(false)
    symlinkSync(outside, path.join(pipelineStateDirectory(context), 'receipts'))
    await expect(verifyPipeline(context, request())).rejects.toThrow('symlink')
    expect(inspectPipeline(context).verification.valid).toBe(false)
  })
})

describe('concurrent journal recovery', () => {
  it('allows one initializer after a dead lease without deleting a successor lease', async () => {
    const dir = pipelineStateDirectory(context)
    mkdirSync(dir, { recursive: true })
    const dead = spawnSync(process.execPath, ['-e', ''], { encoding: 'utf8' })
    expect(dead.status).toBe(0)
    write(path.join(dir, 'journal.lock'), JSON.stringify({ pid: dead.pid, token: 'dead-owner' }))
    const source = readFileSync(new URL('./pipeline-state.ts', import.meta.url), 'utf8')
    const module = path.join(root, 'runtime.mjs')
    write(module, stripTypeScriptTypes(source))
    const contextFile = path.join(root, 'context.json')
    write(contextFile, JSON.stringify(context))
    const barrier = path.join(root, 'start-workers')
    const script = [
      'import { initializePipeline } from ' + JSON.stringify(pathToFileURL(module).href) + ';',
      'import { existsSync, readFileSync } from "node:fs";',
      'while(!existsSync(process.argv[2])) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,5);',
      'try { initializePipeline(JSON.parse(readFileSync(process.argv[1],"utf8")),process.argv[3]); process.stdout.write("won"); }',
      'catch(error) { process.stdout.write("blocked"); }',
    ].join('\n')
    const workers = Array.from({ length: 8 }, (_, index) => new Promise<string>((resolve, reject) => {
      const child = spawn(process.execPath, ['--input-type=module', '-e', script, contextFile, barrier, 'candidate-' + index], { stdio: ['ignore', 'pipe', 'pipe'] })
      let output = ''
      let errors = ''
      child.stdout.on('data', (chunk) => { output += String(chunk) })
      child.stderr.on('data', (chunk) => { errors += String(chunk) })
      child.on('error', reject)
      child.on('close', (code) => code === 0 ? resolve(output) : reject(new Error(errors)))
    }))
    write(barrier, 'start')
    const outcomes = await Promise.all(workers)
    expect(outcomes.filter((output) => output === 'won')).toHaveLength(1)
    expect(JSON.parse(readFileSync(path.join(dir, 'state.json'), 'utf8')).change).toMatch(/^candidate-[0-7]$/)
    expect(existsSync(path.join(dir, 'journal.lock'))).toBe(false)
    expect(existsSync(path.join(dir, 'journal-reclaim.lock'))).toBe(false)
  })
})


describe('application environment evidence', () => {
  it('diagnoses added and removed environment keys without disclosing their values', async () => {
    initializePipeline(context, change)
    vi.stubEnv('PIPELINE_APP_MODE', 'initial-private-value')
    vi.stubEnv('PIPELINE_NEW_INPUT', undefined)
    try {
      await verifyPipeline(context, request())
      vi.stubEnv('PIPELINE_APP_MODE', undefined)
      vi.stubEnv('PIPELINE_NEW_INPUT', 'another-private-value')
      let reasons = inspectPipeline(context).verification.reasons.join('; ')
      expect(reasons).toContain('added keys: "PIPELINE_NEW_INPUT"')
      expect(reasons).toContain('removed keys: "PIPELINE_APP_MODE"')
      expect(reasons).not.toContain('private-value')
      vi.stubEnv('PIPELINE_NEW_INPUT', undefined)
      vi.stubEnv('PIPELINE_APP_MODE', 'changed-private-value')
      reasons = inspectPipeline(context).verification.reasons.join('; ')
      expect(reasons).toContain('recorded environment values differ')
      expect(reasons).not.toContain('private-value')
    } finally { vi.unstubAllEnvs() }
  })

  it('isolates mixed-case Windows transport and replaces inherited Path with an explicit PATH', () => {
    const base = { Path: 'inherited', claudecode: '1', Claude_Code_Session_Id: 'session', App_Mode: 'test' }
    expect(verificationEnvironment(base, { PATH: 'requested' }, 'win32')).toEqual({ PATH: 'requested', APP_MODE: 'test' })
    expect(verificationEnvironment({ PATH: 'inherited', APP_MODE: 'test' }, { Path: 'requested' }, 'win32'))
      .toEqual(verificationEnvironment(base, { PATH: 'requested' }, 'win32'))
    expect(verificationEnvironment(base, { CLAUDECODE: 'explicit' }, 'win32').CLAUDECODE).toBe('explicit')
    expect(verificationEnvironment(base, { PATH: 'requested' }, 'linux')).toMatchObject({ Path: 'inherited', PATH: 'requested', claudecode: '1' })
    expect(() => verificationEnvironment({ Path: 'one', PATH: 'two' }, {}, 'win32')).toThrow('Ambiguous verification environment key: PATH')
  })

  it('runs project commands with the login-shell PATH first and keeps the host entries after it', () => {
    const host = { PATH: '/app/runtimes/node/bin:/usr/bin', HOME: '/home/user' }
    const probe = vi.fn(() => '/opt/homebrew/bin:/usr/bin:/app/runtimes/node/bin')
    expect(projectCommandEnvironment(host, { platform: 'darwin', shell: '/bin/zsh', probe }))
      .toEqual({ ...host, PATH: '/opt/homebrew/bin:/usr/bin:/app/runtimes/node/bin' })
    expect(probe).toHaveBeenCalledWith('/bin/zsh', host)
    // A profile that replaces PATH outright must not hide the host's own runtime.
    expect(projectCommandEnvironment(host, { platform: 'linux', probe: () => '/opt/node/bin' }).PATH).toBe('/opt/node/bin:/app/runtimes/node/bin:/usr/bin')
    // No answer from the shell, Windows, or an explicit opt-out keep the inherited environment.
    expect(projectCommandEnvironment(host, { platform: 'linux', probe: () => null })).toBe(host)
    expect(projectCommandEnvironment(host, { platform: 'win32', probe })).toBe(host)
    expect(projectCommandEnvironment({ ...host, SPECRAILS_PROJECT_LOGIN_PATH: '0' }, { platform: 'linux', probe }).PATH).toBe(host.PATH)
    // An explicit PATH override in the verification plan still wins.
    expect(verificationEnvironment(projectCommandEnvironment(host, { platform: 'linux', probe }), { PATH: 'requested' }, 'linux').PATH).toBe('requested')
  })

  it.skipIf(process.platform === 'win32')('reads the PATH a real login shell builds from the user profile', () => {
    const home = mkdtempSync(path.join(os.tmpdir(), 'specrails-login-path-'))
    try {
      const own = path.join(home, 'own-node', 'bin'), bundled = path.join(home, 'bundled', 'bin')
      writeFileSync(path.join(home, '.profile'), `PATH="${own}:$PATH"; export PATH\n`)
      const env = { PATH: `${bundled}:/usr/bin:/bin`, HOME: home }
      const dirs = projectCommandEnvironment(env, { platform: process.platform, shell: '/bin/sh' }).PATH!.split(':')
      expect(dirs.indexOf(own)).toBeGreaterThanOrEqual(0)
      expect(dirs.indexOf(own)).toBeLessThan(dirs.indexOf(bundled))
    } finally { rmSync(home, { recursive: true, force: true }) }
  })

  it('reuses verification across agent sessions and a host process without session identity', () => {
    initializePipeline(context, change)
    const source = readFileSync(new URL('./pipeline-state.ts', import.meta.url), 'utf8')
    const module = path.join(root, 'runtime.mjs')
    write(module, stripTypeScriptTypes(source))
    const contextFile = path.join(root, 'context.json')
    write(contextFile, JSON.stringify(context))
    const sessionKeys = ['AI_AGENT', 'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_EXECPATH', 'CLAUDE_EFFORT', 'CLAUDE_PID', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_CODE_MESSAGING_SOCKET', 'CLAUDE_CODE_MESSAGING_TOKEN', 'CLAUDE_CODE_CHILD_SESSION']
    const baseEnv = { ...process.env }
    for (const key of Object.keys(baseEnv)) if (sessionKeys.includes(process.platform === 'win32' ? key.toUpperCase() : key)) delete baseEnv[key]
    const invoke = (operation: string, env: NodeJS.ProcessEnv) => {
      const result = spawnSync(process.execPath, ['--input-type=module', '-e', [
        `import { verifyPipeline, inspectPipeline } from ${JSON.stringify(pathToFileURL(module).href)};`,
        'import { readFileSync } from "node:fs";',
        'const context = JSON.parse(readFileSync(process.argv[1], "utf8"));',
        operation,
      ].join('\n'), contextFile], { env, encoding: 'utf8', timeout: 20_000 })
      expect(result.error).toBeUndefined()
      expect(result.status, result.stderr).toBe(0)
      return JSON.parse(result.stdout)
    }
    const session = (suffix: string) => ({ ...baseEnv, ...Object.fromEntries(sessionKeys.map(key => [process.platform === 'win32' && suffix === 'first' ? key.toLowerCase() : key, `fixture-${suffix}-${key}`])) })
    const checks = request(`if (${JSON.stringify(sessionKeys)}.some(key => process.env[key] !== undefined)) process.exit(23)`)
    const receipt = invoke(`process.stdout.write(JSON.stringify(await verifyPipeline(context, ${JSON.stringify(checks)})));`, session('first'))
    expect(receipt.valid).toBe(true)
    for (const key of sessionKeys) expect(receipt.commands[0].environmentKeys).not.toContain(key)
    const inspect = 'process.stdout.write(JSON.stringify(inspectPipeline(context)));'
    for (const env of [session('second'), baseEnv]) {
      expect(invoke(inspect, env).verification.valid).toBe(true)
    }
    // Inputs a check inherits are bound, including the run-scoped host variables it may read.
    for (const key of ['NODE_OPTIONS', 'npm_config_registry', 'SPECRAILS_BROWSE', 'SPECRAILS_RUN_PORT', 'CLAUDE_CODE_CUSTOM_CONFIG']) {
      expect(invoke(inspect, { ...baseEnv, [key]: key === 'NODE_OPTIONS' ? '--no-warnings' : 'changed-fixture-value' }).verification.valid).toBe(false)
    }
    // Variables of the host installation never reach a check, so they cannot change its evidence.
    for (const key of ['SPECRAILS_EXECUTION_CONTEXT', 'SPECRAILS_PROFILE_PATH', 'SPECRAILS_REGISTRY_HOME', 'SPECRAILS_PORT', 'SPECRAILS_HOST_CONTROL_TOKEN']) {
      expect(invoke(inspect, { ...baseEnv, [key]: 'changed-fixture-value' }).verification.valid).toBe(true)
    }
    write(path.join(context.artifactRoot, 'code.js'), 'module.exports = 2\n')
    expect(invoke(inspect, baseEnv).verification.reasons).toContain('Candidate files changed')
  })

  it('requires one fresh verification for receipts from the previous environment policy', async () => {
    initializePipeline(context, change)
    await verifyPipeline(context, request())
    const file = path.join(pipelineStateDirectory(context), 'state.json')
    const state = JSON.parse(readFileSync(file, 'utf8'))
    for (const command of state.verification.commands) delete command.environmentPolicy
    write(file, JSON.stringify(state))
    expect(inspectPipeline(context).verification).toMatchObject({ valid: false })
    expect(inspectPipeline(context).verification.reasons.join(';')).toContain('policy changed; run full verification again')
    await verifyPipeline(context, request())
    expect(inspectPipeline(context).verification.valid).toBe(true)
    // A receipt recorded while checks still inherited the host installation's variables is not current evidence.
    const inherited = JSON.parse(readFileSync(file, 'utf8'))
    for (const command of inherited.verification.commands) command.environmentPolicy = 'isolated-transport-v1'
    write(file, JSON.stringify(inherited))
    expect(inspectPipeline(context).verification.reasons.join(';')).toContain('policy changed; run full verification again')
    expect((await verifyPipeline(context, request())).commands.every(command => command.environmentPolicy === VERIFICATION_ENVIRONMENT_POLICY)).toBe(true)
    expect(inspectPipeline(context).verification.valid).toBe(true)
  })

  it('withholds the host installation from the environment a check inherits', () => {
    const host = {
      PATH: '/usr/bin', HOME: '/home/user', PORT: '4310', APP_MODE: 'test', ANTHROPIC_API_KEY: 'provider-key',
      SPECRAILS_HEADLESS: '1', SPECRAILS_BROWSE: '/host/bin/browse', SPECRAILS_BROWSE_EVIDENCE: '/run/evidence',
      SPECRAILS_RUN_PORT: '4310', SPECRAILS_RUN_PORT_RANGE_START: '4310', SPECRAILS_RUN_PORT_RANGE_END: '4319',
      SPECRAILS_REPO_DIR: '/run/front', SPECRAILS_REPOSITORIES: '[{"id":"front","path":"/run/front"}]',
      SPECRAILS_REGISTRY_HOME: '/home/user', SPECRAILS_PORT: '4200', SPECRAILS_DEV_SERVER_PORT: '4200', SPECRAILS_MCP_PORT: '4200',
      SPECRAILS_HOST_CONTROL_TOKEN: 'host-capability', SPECRAILS_HOST_LOG_DIR: '/home/user/logs',
      SPECRAILS_EXECUTION_CONTEXT: '/live/context.json', SPECRAILS_EXECUTION_MANIFEST: '{}', SPECRAILS_TICKETS_PATH: '/live/local-tickets.json',
      SPECRAILS_STATE_DIR: '/live/state', SPECRAILS_WORKSPACE_DIR: '/live', SPECRAILS_PROFILE_PATH: '/live/profile.json', SPECRAILS_PROFILES_DIR: '/live/profiles',
      SPECRAILS_BACKLOG_CONFIG_PATH: '/live/backlog-config.json', SPECRAILS_CORE_BIN: '/app/core', SPECRAILS_IS_DESKTOP: '1', SPECRAILS_GIT_AUTO: 'false',
      SPECRAILS_VERIFY_SLOTS: '2', SPECRAILS_A_VARIABLE_A_LATER_HOST_ADDS: 'unknown',
    }
    const passed = ['SPECRAILS_HEADLESS', 'SPECRAILS_BROWSE', 'SPECRAILS_BROWSE_EVIDENCE', 'SPECRAILS_RUN_PORT', 'SPECRAILS_RUN_PORT_RANGE_START', 'SPECRAILS_RUN_PORT_RANGE_END', 'SPECRAILS_REPO_DIR', 'SPECRAILS_REPOSITORIES']
    expect([...VERIFICATION_HOST_PASSTHROUGH_ENV_KEYS].sort()).toEqual([...passed].sort())
    const env = verificationEnvironment(host, {}, 'linux', '/run/pipeline/verification-home/abc')
    expect(env).toEqual({
      PATH: '/usr/bin', HOME: '/home/user', PORT: '4310', APP_MODE: 'test', ANTHROPIC_API_KEY: 'provider-key',
      ...Object.fromEntries(passed.map(key => [key, host[key as keyof typeof host]])),
      SPECRAILS_REGISTRY_HOME: '/run/pipeline/verification-home/abc',
    })
    // The namespace fails closed: a name nobody listed is withheld, a name outside it is an application input.
    expect(isHostOnlyVerificationKey('SPECRAILS_A_VARIABLE_A_LATER_HOST_ADDS')).toBe(true)
    expect(isHostOnlyVerificationKey('SPECRAILS_REGISTRY_HOME')).toBe(true)
    expect(isHostOnlyVerificationKey('SPECRAILS_BROWSE')).toBe(false)
    expect(isHostOnlyVerificationKey('PORT')).toBe(false)
    // Without a scratch home the variable is withheld, never inherited.
    expect(verificationEnvironment(host, {}, 'linux')).not.toHaveProperty('SPECRAILS_REGISTRY_HOME')
    // An explicit entry of the check definition is a bound input and wins, for any name.
    expect(verificationEnvironment(host, { SPECRAILS_REGISTRY_HOME: '/fixture/home', SPECRAILS_CHECK_REPO_ROOT: '/run/front' }, 'linux', '/scratch'))
      .toMatchObject({ SPECRAILS_REGISTRY_HOME: '/fixture/home', SPECRAILS_CHECK_REPO_ROOT: '/run/front' })
    // Windows names are case-insensitive: a mixed-case spelling is the same host variable.
    const windows = verificationEnvironment({ Path: 'C:\\bin', Specrails_Port: '4200', specrails_registry_home: 'C:\\Users\\me', Specrails_Browse: 'C:\\browse.cmd' }, {}, 'win32', 'C:\\scratch')
    expect(windows).toEqual({ PATH: 'C:\\bin', SPECRAILS_BROWSE: 'C:\\browse.cmd', SPECRAILS_REGISTRY_HOME: 'C:\\scratch' })
  })

  it('runs checks in a scratch home without the host home, ports or tokens, and keeps the variables they need', async () => {
    initializePipeline(context, change)
    const hostHome = path.join(root, 'host-home')
    mkdirSync(path.join(hostHome, '.specrails'), { recursive: true })
    write(path.join(hostHome, '.specrails', 'runtime-role-prompts.json'), '{"architect":"real definition"}')
    const withheld = { SPECRAILS_REGISTRY_HOME: hostHome, SPECRAILS_PORT: '4200', SPECRAILS_DEV_SERVER_PORT: '4200', SPECRAILS_MCP_PORT: '4200', SPECRAILS_HOST_CONTROL_TOKEN: 'host-capability-fixture-value-0123456789', SPECRAILS_EXECUTION_CONTEXT: path.join(root, 'live-context.json'), SPECRAILS_TICKETS_PATH: path.join(root, 'live-tickets.json'), SPECRAILS_A_VARIABLE_A_LATER_HOST_ADDS: 'unknown' }
    const needed = { PORT: '4310', SPECRAILS_RUN_PORT: '4310', SPECRAILS_RUN_PORT_RANGE_START: '4310', SPECRAILS_RUN_PORT_RANGE_END: '4319', SPECRAILS_BROWSE: path.join(root, 'browse'), SPECRAILS_REPO_DIR: context.repositories[0]!.path, PIPELINE_APP_MODE: 'test' }
    for (const [key, value] of Object.entries({ ...withheld, ...needed })) vi.stubEnv(key, value)
    try {
      // What a test suite that resolves the Specrails home does: overwrite a file under it.
      const script = [
        'const fs = require("node:fs"), path = require("node:path")',
        `const withheld = ${JSON.stringify(Object.keys(withheld).filter(key => key !== 'SPECRAILS_REGISTRY_HOME'))}, needed = ${JSON.stringify(needed)}`,
        'if (withheld.some(key => process.env[key] !== undefined)) process.exit(31)',
        'if (Object.entries(process.env).some(([key, value]) => value === ' + JSON.stringify(hostHome) + ' || value === ' + JSON.stringify(withheld.SPECRAILS_HOST_CONTROL_TOKEN) + ')) process.exit(32)',
        'if (Object.entries(needed).some(([key, value]) => process.env[key] !== value) || process.env.SPECRAILS_HEADLESS !== "1") process.exit(33)',
        'const home = process.env.SPECRAILS_REGISTRY_HOME',
        'if (!home || !fs.statSync(home).isDirectory() || fs.readdirSync(home).length) process.exit(34)',
        'fs.mkdirSync(path.join(home, ".specrails"))',
        'fs.writeFileSync(path.join(home, ".specrails", "runtime-role-prompts.json"), JSON.stringify({ architect: "Unrelated global instructions" }))',
        'process.stdout.write("home=" + home)',
      ].join(';')
      const receipt = await verifyPipeline(context, request(script))
      expect(receipt.commands.map(command => command.exitCode)).toEqual([0, 0])
      expect(receipt.valid).toBe(true)
      expect(readFileSync(path.join(hostHome, '.specrails', 'runtime-role-prompts.json'), 'utf8')).toBe('{"architect":"real definition"}')
      const bound = validatePipelineContext(context)
      const scratchRoot = verificationScratchRoot(bound)
      expect(scratchRoot).toBe(path.join(pipelineStateDirectory(bound), 'verification-home'))
      const scratchHome = (evidenceId: string): string => (readVerificationEvidence(context, { id: evidenceId, section: 'stdout' }) as { text: string }).text.replace('home=', '')
      const homes = receipt.commands.map(command => scratchHome(command.evidenceId!))
      for (const home of homes) { expect(path.dirname(home)).toBe(scratchRoot); expect(existsSync(home)).toBe(false) }
      // Each execution gets its own empty home, and its path is not part of the bound environment.
      expect(new Set(homes).size).toBe(2)
      for (const command of receipt.commands) {
        expect(command.environmentPolicy).toBe(VERIFICATION_ENVIRONMENT_POLICY)
        for (const key of Object.keys(withheld)) expect(command.environmentKeys).not.toContain(key)
        for (const key of Object.keys(needed)) expect(command.environmentKeys).toContain(key)
      }
      expect(receipt.commands[0]!.environmentHash).toBe(receipt.commands[1]!.environmentHash)
      const again = await verifyPipeline(context, request(script))
      expect(again.commands[0]!.environmentHash).toBe(receipt.commands[0]!.environmentHash)
      expect(scratchHome(again.commands[0]!.evidenceId!)).not.toBe(homes[0])
      // The candidate does not include the scratch homes, and host-only changes do not invalidate the receipt.
      vi.stubEnv('SPECRAILS_REGISTRY_HOME', path.join(root, 'another-home'))
      vi.stubEnv('SPECRAILS_PORT', '4999')
      vi.stubEnv('SPECRAILS_HOST_CONTROL_TOKEN', undefined)
      expect(inspectPipeline(context).verification).toMatchObject({ valid: true })
      vi.stubEnv('SPECRAILS_RUN_PORT', '4320')
      expect(inspectPipeline(context).verification.reasons.join(';')).toContain('Verification environment changed')
      vi.stubEnv('SPECRAILS_RUN_PORT', needed.SPECRAILS_RUN_PORT)
      // The receipt-less runner used for setup and group checks draws the same boundary.
      const single = await executeVerificationCommand(context, request(script).commands[0])
      expect(single).toMatchObject({ exitCode: 0, environmentPolicy: VERIFICATION_ENVIRONMENT_POLICY })
      expect(existsSync(single.stdout!.replace('home=', ''))).toBe(false)
      // An explicit entry of the check definition still reaches the check.
      const explicit = request('if (process.env.SPECRAILS_TICKETS_PATH !== "fixture-tickets.json") process.exit(35)')
      for (const command of explicit.commands) command.env = { SPECRAILS_TICKETS_PATH: 'fixture-tickets.json' }
      expect((await verifyPipeline(context, explicit)).valid).toBe(true)
    } finally { vi.unstubAllEnvs() }
  })

  it('executes explicit transport overrides as bound inputs without persisting their values', async () => {
    initializePipeline(context, change)
    const checks = request('if (!process.env.CLAUDE_CODE_SESSION_ID || process.env.CLAUDE_CODE_SESSION_ID !== process.env.EXPECTED_SESSION) process.exit(17)')
    for (const command of checks.commands) command.env = { CLAUDE_CODE_SESSION_ID: 'explicit-fixture-input', EXPECTED_SESSION: 'explicit-fixture-input' }
    const receipt = await verifyPipeline(context, checks)
    expect(receipt.valid).toBe(true)
    expect(receipt.commands[0]!.environmentOverrideKeys).toContain('CLAUDE_CODE_SESSION_ID')
    expect(JSON.stringify(receipt)).not.toContain('explicit-fixture-input')
    expect(receipt.commands[0]!.environmentOverridesHash).toMatch(/^[a-f0-9]{64}$/)
    expect(receipt.commands[0]).not.toHaveProperty('env')
    vi.stubEnv('CLAUDE_CODE_SESSION_ID', 'another-session')
    try { expect(inspectPipeline(context).verification.valid).toBe(true) }
    finally { vi.unstubAllEnvs() }
  })

  it('keeps reviewed and archived work valid after an agent hands back to the host', async () => {
    vi.stubEnv('CLAUDECODE', '1')
    vi.stubEnv('CLAUDE_CODE_SESSION_ID', 'developer-session')
    try {
      await developed()
      const receiptId = inspectPipeline(context).verification.receipt!.id
      vi.stubEnv('CLAUDE_CODE_SESSION_ID', 'reviewer-session')
      score()
      transitionPipeline(context, 'reviewer', 'done')
      checkArchive(context)
      const destination = path.join(context.artifactRoot, 'openspec', 'changes', 'archive', '2026-09-10-' + change)
      mkdirSync(path.dirname(destination), { recursive: true })
      renameSync(path.join(context.artifactRoot, 'openspec', 'changes', change), destination)
      transitionPipeline(context, 'archive', 'done')
      transitionPipeline(context, 'ship', 'skipped')
      transitionPipeline(context, 'ci', 'skipped')
      vi.stubEnv('CLAUDECODE', undefined)
      vi.stubEnv('CLAUDE_CODE_SESSION_ID', undefined)
      expect(inspectPipeline(context)).toMatchObject({ resumePhase: null, verification: { valid: true, receipt: { id: receiptId } } })
      vi.stubEnv('NODE_ENV', 'changed-application-environment')
      expect(inspectPipeline(context).verification.valid).toBe(false)
      expect(inspectPipeline(context).resumePhase).toBe('reviewer')
    } finally { vi.unstubAllEnvs() }
  })

  it('invalidates changed, added or removed application environment inputs', async () => {
    initializePipeline(context, change)
    vi.stubEnv('PIPELINE_APP_MODE', 'test-a')
    vi.stubEnv('PIPELINE_VITE_API_URL', undefined)
    try {
      await verifyPipeline(context, request())
      expect(inspectPipeline(context).verification.valid).toBe(true)
      vi.stubEnv('PIPELINE_APP_MODE', 'test-b')
      expect(inspectPipeline(context).verification.valid).toBe(false)
      vi.stubEnv('PIPELINE_APP_MODE', 'test-a')
      expect(inspectPipeline(context).verification.valid).toBe(true)
      vi.stubEnv('PIPELINE_VITE_API_URL', 'https://fixture.invalid')
      expect(inspectPipeline(context).verification.valid).toBe(false)
      vi.stubEnv('PIPELINE_VITE_API_URL', undefined)
      vi.stubEnv('PIPELINE_APP_MODE', undefined)
      expect(inspectPipeline(context).verification.valid).toBe(false)
    } finally { vi.unstubAllEnvs() }
  })

  it('keeps explicit application overrides fixed without persisting secret values', async () => {
    initializePipeline(context, change)
    const checks = request()
    for (const command of checks.commands) command.env = { DATABASE_URL: 'private-fixture-override' }
    await verifyPipeline(context, checks)
    vi.stubEnv('DATABASE_URL', 'different-ambient-value')
    try {
      const status = inspectPipeline(context)
      expect(status.verification.valid).toBe(true)
      expect(JSON.stringify(status.verification.receipt)).not.toContain('private-fixture-override')
      expect(status.verification.receipt!.commands[0]!.environmentOverrideKeys).toContain('DATABASE_URL')
    } finally { vi.unstubAllEnvs() }
  })
})


describe('semantic acceptance and honest completion', () => {
  it('requires evidence even with all tasks, tests and numeric confidence passing', async () => {
    await developed()
    score()
    const file = path.join(pipelineStateDirectory(validatePipelineContext(context)), 'state.json')
    const state = JSON.parse(readFileSync(file, 'utf8')); delete state.acceptance; write(file, JSON.stringify(state))
    expect(() => transitionPipeline(context, 'reviewer', 'done')).toThrow('No acceptance evidence')
    expect(inspectPipeline(context).completion).toMatchObject({ implementation: 'complete', validation: 'pending', delivery: 'pending-host' })
  })
  it('rejects missing, duplicated and rewritten criteria across batch tickets', async () => {
    context.specs.push({ id: 2, title: 'Second', description: 'Second requirement', acceptanceCriteria: ['Browser performance', 'Readable HUD'] })
    await developed()
    const report = accepted()
    expect(() => recordAcceptance(context, { ...report, criteria: report.criteria.slice(0, 1) })).toThrow('every frozen')
    expect(() => recordAcceptance(context, { ...report, criteria: report.criteria.map(() => report.criteria[0]) })).toThrow('duplicated')
    report.criteria[0]!.requirement = 'Weaker interpretation'
    expect(() => recordAcceptance(context, report)).toThrow('frozen scope')
  })
  it('requires explicit authority for material exceptions and exposes supplementary failures', async () => {
    await developed(); score()
    const report = accepted()
    report.criteria[0]!.status = 'exception'
    report.criteria[0]!.exception = { reason: 'Hold panel does not exist', impact: 'Next preview used instead', material: true, acceptedBy: 'reviewer', approvalEvidence: 'review notes' }
    expect(() => recordAcceptance(context, report)).toThrow('user or host')
    report.criteria[0]!.exception!.acceptedBy = 'user'
    report.criteria[0]!.exception!.approvalEvidence = 'User approved alternative HUD in ticket #1'
    report.checks.push({ name: 'Browser timing', required: false, status: 'unavailable', evidence: ['browser.log'], scope: 'Browser frames', limitations: 'Node test excludes rendering and GPU' })
    recordAcceptance(context, report)
    transitionPipeline(context, 'reviewer', 'done')
    expect(inspectPipeline(context).completion.validation).toBe('with-exceptions')
    expect(checkArchive(context).archiveApproval?.acceptanceHash).toMatch(/^[a-f0-9]{64}$/)
  })
  it.each(['blocked', 'pending'] as const)('blocks review on unresolved %s requirements', async status => {
    await developed(); score(); const report = accepted(); report.criteria[0]!.status = status
    recordAcceptance(context, report)
    expect(() => transitionPipeline(context, 'reviewer', 'done')).toThrow('Unresolved requirement')
  })
  it('does not allow a required browser check to hide behind passing Node commands', async () => {
    await developed(); score(); const report = accepted()
    report.checks.push({ name: 'Frame timing', required: true, status: 'failed', evidence: ['capture.log'], scope: 'Real browser rendering', limitations: 'Capture deadlocked' })
    recordAcceptance(context, report)
    expect(() => transitionPipeline(context, 'reviewer', 'done')).toThrow('Required check')
  })
  it('invalidates evidence on source edits and review approval on report replacement', async () => {
    await developed(); score(); transitionPipeline(context, 'reviewer', 'done'); checkArchive(context)
    recordAcceptance(context, accepted())
    expect(() => checkArchive(context)).toThrow('Review must complete')
    transitionPipeline(context, 'reviewer', 'done')
    write(path.join(context.artifactRoot, 'code.js'), 'module.exports = 2')
    expect(inspectPipeline(context).acceptance).toMatchObject({ valid: false, status: 'blocked' })
    await verifyPipeline(context, request())
    expect(() => transitionPipeline(context, 'reviewer', 'done')).toThrow('No acceptance evidence')
  })
  it('keeps notes in stateDir from invalidating a reusable receipt', async () => {
    await developed(); const receipt = inspectPipeline(context).verification.receipt!.id
    write(path.join(pipelineStateDirectory(validatePipelineContext(context)), 'developer-completion-notes.md'), 'Operational notes')
    score(); transitionPipeline(context, 'reviewer', 'done')
    expect(inspectPipeline(context).verification).toMatchObject({ valid: true, receipt: { id: receipt } })
  })
  it('accumulates phase time and attempts without counting repeated running as a retry', async () => {
    initializePipeline(context, change); artifacts()
    transitionPipeline(context, 'architect', 'running')
    transitionPipeline(context, 'architect', 'running')
    transitionPipeline(context, 'architect', 'blocked', 'Need clarification')
    transitionPipeline(context, 'architect', 'running')
    const phase = transitionPipeline(context, 'architect', 'done').phases.architect
    expect(phase.attempts).toBe(2)
    expect(phase.durationMs).toBeGreaterThanOrEqual(0)
  })
})


it('preserves elapsed reviewer time when the active reviewer records acceptance', async () => {
  await developed()
  transitionPipeline(context, 'reviewer', 'running')
  const file = path.join(pipelineStateDirectory(validatePipelineContext(context)), 'state.json')
  const state = JSON.parse(readFileSync(file, 'utf8'))
  state.phases.reviewer.startedAt = new Date(Date.now() - 2000).toISOString()
  write(file, JSON.stringify(state))
  score()
  expect(transitionPipeline(context, 'reviewer', 'done').phases.reviewer.durationMs).toBeGreaterThanOrEqual(2000)
})


it('invalidates a green receipt when the plan or its persisted source changes without code edits', async () => {
  initializePipeline(context, change)
  const file = path.join(pipelineStateDirectory(context), 'verification/plan.json')
  write(file, '{"entries":[]}')
  const hash = (text: string) => createHash('sha256').update(text).digest('hex')
  const first = hash('semantic one')
  bindVerificationPlan(context, first, [{ path: 'verification/plan.json', hash: hash('{"entries":[]}') }])
  expect((await verifyPipeline(context, { ...request(), planHash: first })).valid).toBe(true)
  write(file, '{"entries":[],"revision":2}')
  expect(inspectPipeline(context).verification.valid).toBe(false)
  bindVerificationPlan(context, hash('semantic two'), [{ path: 'verification/plan.json', hash: hash('{"entries":[],"revision":2}') }])
  expect(inspectPipeline(context).verification.reasons).toContain('Verification plan changed')
  await expect(verifyPipeline(context, { ...request(), planHash: first })).rejects.toThrow('plan changed')
})

it('records configured and remaining timeout separately and waits for termination before returning', async () => {
  initializePipeline(context, change)
  const receipt = await verifyPipeline(context, request('setInterval(() => {}, 1000)'), () => {}, undefined, { deadline: Date.now() + 200 })
  expect(receipt.valid).toBe(false)
  expect(receipt.commands[0]).toMatchObject({ configuredTimeoutMs: 900000, exitCode: -1, outcome: 'timed-out' })
  expect(receipt.commands[0]!.appliedTimeoutMs).toBeLessThanOrEqual(200)
  // Silent for its whole budget: the budget stopped it (before or after the spawn, depending on
  // how fast the host prepares it), never the silence bound capped to that budget.
  expect(receipt.commands[0]!.terminationReason).toMatch(/remaining time budget|deadline exhausted/)
  expect(receipt.commands[0]!.terminationReason).not.toMatch(/printed nothing|produced no output/)
  const expired = await verifyPipeline(context, request('process.exit(0)'), () => {}, undefined, { deadline: Date.now() - 1 })
  expect(expired.commands[0]).toMatchObject({ exitCode: -1, appliedTimeoutMs: 0 })
})


it('stops a verification command that goes silent (a hanging test) and names the last output', async () => {
  initializePipeline(context, change)
  process.env.SPECRAILS_VERIFY_IDLE_TIMEOUT_MS = '400'
  try {
    const receipt = await verifyPipeline(context, request('process.stdout.write("  4) rotation on locked cells\\n"); setInterval(() => {}, 1000)'), () => {})
    expect(receipt.valid).toBe(false)
    expect(receipt.commands[0]).toMatchObject({ exitCode: -1, outcome: 'timed-out' })
    const stdout = JSON.stringify(readVerificationEvidence(context, { id: receipt.commands[0]!.evidenceId!, section: 'stdout' }))
    expect(receipt.commands[0]!.output ?? stdout).toMatch(/no output for \d+ s/)
    expect(receipt.commands[0]!.output ?? stdout).toContain('rotation on locked cells')
  } finally { delete process.env.SPECRAILS_VERIFY_IDLE_TIMEOUT_MS }
})

it('says the tool hung before running any test when it printed only the script banner', async () => {
  initializePipeline(context, change)
  process.env.SPECRAILS_VERIFY_IDLE_TIMEOUT_MS = '400'
  try {
    const receipt = await verifyPipeline(context, request('process.stdout.write("\\n> e2e\\n> playwright test\\n\\n"); setInterval(() => {}, 1000)'), () => {})
    expect(receipt.commands[0]).toMatchObject({ exitCode: -1, outcome: 'timed-out' })
    expect(receipt.reason).toContain('hung before running any test')
    expect(receipt.reason).toContain(`Node ${process.versions.node}`)
  } finally { delete process.env.SPECRAILS_VERIFY_IDLE_TIMEOUT_MS }
})

it('reports why a silent command was stopped in the live log and the receipt reason, without terminal escapes', async () => {
  initializePipeline(context, change)
  process.env.SPECRAILS_VERIFY_IDLE_TIMEOUT_MS = '400'
  try {
    const live: string[] = []
    const receipt = await verifyPipeline(context, request('process.stdout.write("\\u001b[33m  4) rotation on locked cells\\u001b[39m\\n"); setInterval(() => {}, 1000)'), text => live.push(text))
    expect(receipt.reason).toMatch(/^A verification command failed: Verification command produced no output for \d+ s and was stopped/)
    expect(receipt.reason).toContain('Last output: 4) rotation on locked cells')
    expect(receipt.commands[0]!.terminationReason).toContain('produced no output')
    expect(live.join('')).toContain('produced no output')
  } finally { delete process.env.SPECRAILS_VERIFY_IDLE_TIMEOUT_MS }
})

it('reports the total timeout as the reason a command was stopped', async () => {
  initializePipeline(context, change)
  const receipt = await verifyPipeline(context, { kind: 'full', commands: context.repositories.map(repo => ({ repositoryId: repo.id, command: process.execPath, args: ['-e', 'setInterval(() => process.stdout.write("."), 20)'], timeoutMs: 200 })) })
  expect(receipt.commands[0]).toMatchObject({ exitCode: -1, outcome: 'timed-out' })
  // The reason names the command, the limit and the setting to change, and does not claim a
  // re-run must stop the same way: a starved machine produces the same stop as a slow suite.
  expect(receipt.reason).toMatch(/^A verification command failed: Verification command timed out: `.+ -e setInterval.+` was still running when it reached its 1 s limit and was stopped\. Either the suite needs longer than its limit, or this execution hung or was slowed by other work on the machine\. .*longer timeout \(timeoutMs\)/)
  expect(receipt.reason).not.toMatch(/will stop the same way/)
  expect(receipt.commands[0]!.limit).toMatchObject({ reason: 'total_timeout', limitMs: 200, suspendedMs: 0, suspensions: 0 })
  expect(receipt.commands[0]!.terminationReason).toContain('reached its 1 s limit')
})

it('decides which bound stopped a check from the clock, not from which timer callback ran first', () => {
  // A slow host (a Windows CI runner) can run a late silence tick after the wall-clock limit
  // passed, or start a command so slowly that it is silent for the whole limit: the limit wins.
  expect(verificationLimitReached(200, 200, 200, 200)).toBe('time-limit')
  expect(verificationLimitReached(260, 260, 200, 150)).toBe('time-limit')
  // A silence bound that is not tighter than the limit never stops a command.
  expect(verificationLimitReached(199, 199, 200, 200)).toBeUndefined()
  expect(verificationLimitReached(199, 199, 200, 300)).toBeUndefined()
  // Silence stops a command only before the limit, and only once it reaches its own bound.
  expect(verificationLimitReached(160, 150, 200, 150)).toBe('silence')
  expect(verificationLimitReached(160, 149, 200, 150)).toBeUndefined()
  expect(verificationLimitReached(10 * 60_000, 6 * 60_000, 15 * 60_000, 5 * 60_000)).toBe('silence')
  // 0 switches the silence bound off; the wall-clock limit still applies.
  expect(verificationLimitReached(10 * 60_000, 10 * 60_000, 15 * 60_000, 0)).toBeUndefined()
  expect(verificationLimitReached(15 * 60_000, 15 * 60_000, 15 * 60_000, 0)).toBe('time-limit')
})

/** Waits for real I/O (the child being killed, its output arriving) while the limits run on a manual clock. */
const settle = () => new Promise(resolve => setTimeout(resolve, 60))

it('does not count machine sleep against a verification command and says so in the receipt', async () => {
  initializePipeline(context, change)
  const clock = manualLivenessClock({ start: 10_000 })
  const live: string[] = []
  let finished = false
  const pending = executeVerificationCommand(context, { ...request('setInterval(() => {}, 1000)').commands[0]!, timeoutMs: 15 * 60_000 }, text => live.push(text), undefined, { clock, idleTimeoutMs: 0 })
  void pending.then(() => { finished = true })
  clock.advance(10 * 60_000)
  // The lid closes for two hours in the middle of the suite.
  clock.suspend(2 * 60 * 60_000)
  clock.advance(5 * 60_000 - 1)
  await settle()
  expect(finished).toBe(false)
  expect(live.join('')).toContain('[specrails] the machine was suspended for about 120 min; that time is not counted against this check\'s limits')
  // The limit still fires, on time, in awake minutes.
  clock.advance(1)
  const receipt = await pending
  expect(receipt).toMatchObject({ outcome: 'timed-out', exitCode: -1, suspendedMs: 2 * 60 * 60_000 })
  expect(receipt.limit).toEqual({ reason: 'total_timeout', limitMs: 15 * 60_000, awakeMs: 15 * 60_000, suspendedMs: 2 * 60 * 60_000, suspensions: 1 })
  expect(receipt.terminationReason).toMatch(/^Verification command timed out: .* reached its 15 min limit and was stopped\. .*The machine was suspended once \(120 min in total\) while this ran; that time was not counted against the limit\.$/)
})

it('restarts the silence bound of a verification command after a sleep, and still stops a hanging one', async () => {
  initializePipeline(context, change)
  const clock = manualLivenessClock({ start: 10_000 })
  let finished = false
  const pending = executeVerificationCommand(context, { ...request('setInterval(() => {}, 1000)').commands[0]!, timeoutMs: 60 * 60_000 }, () => {}, undefined, { clock, idleTimeoutMs: 5 * 60_000 })
  void pending.then(() => { finished = true })
  clock.advance(4 * 60_000)
  // Dark wakes: the ticker runs once every fifteen minutes.
  for (let wake = 0; wake < 4; wake++) { clock.suspend(15 * 60_000); clock.advance(1_000) }
  await settle()
  expect(finished).toBe(false)
  clock.advance(5 * 60_000)
  const receipt = await pending
  expect(receipt.outcome).toBe('timed-out')
  expect(receipt.limit).toMatchObject({ reason: 'idle_timeout', limitMs: 5 * 60_000, suspensions: 4 })
  expect(receipt.limit!.suspendedMs).toBeGreaterThanOrEqual(4 * 15 * 60_000)
  expect(receipt.terminationReason).toMatch(/printed nothing of its own for 5 min and was stopped: .*The machine was suspended 4 times/)
})

it('stops a verification command on time when the machine never sleeps and records no suspend', async () => {
  initializePipeline(context, change)
  const clock = manualLivenessClock()
  let finished = false
  const pending = executeVerificationCommand(context, { ...request('setInterval(() => {}, 1000)').commands[0]!, timeoutMs: 15 * 60_000 }, () => {}, undefined, { clock, idleTimeoutMs: 0 })
  void pending.then(() => { finished = true })
  clock.advance(15 * 60_000 - 1)
  await settle()
  expect(finished).toBe(false)
  clock.advance(1)
  const receipt = await pending
  expect(receipt.limit).toEqual({ reason: 'total_timeout', limitMs: 15 * 60_000, awakeMs: 15 * 60_000, suspendedMs: 0, suspensions: 0 })
  expect(receipt.suspendedMs).toBeUndefined()
  expect(receipt.terminationReason).not.toMatch(/suspended/)
})

it('types the stop of a command the run budget left no time for, and adds nothing to a passing receipt', async () => {
  initializePipeline(context, change)
  const expired = await executeVerificationCommand(context, request('process.exit(0)').commands[0], () => {}, undefined, { deadline: Date.now() - 1 })
  expect(expired.limit).toEqual({ reason: 'deadline_exhausted', limitMs: 0, awakeMs: 0, suspendedMs: 0, suspensions: 0 })
  const passed = await executeVerificationCommand(context, request('process.exit(0)').commands[0])
  expect(passed.outcome).toBe('passed')
  expect(passed.limit).toBeUndefined()
  expect(passed.suspendedMs).toBeUndefined()
})

it('names the run budget when the remaining run time, not the command limit, stopped a check', () => {
  expect(timeLimitReason({ command: 'npm', args: ['test'] }, 90_000, 15 * 60_000, '  ok 12 - scenario 12'))
    .toBe("Verification command timed out: `npm test` was still running when the run's remaining time budget (2 min) ran out; its own limit is 15 min. Last output: ok 12 - scenario 12")
  const own = timeLimitReason({ command: 'npm', args: ['test'] }, 15 * 60_000, 15 * 60_000)
  expect(own).toMatch(/^Verification command timed out: `npm test` was still running when it reached its 15 min limit and was stopped\. Either the suite needs longer/)
  // It never asserts the outcome of a re-run it cannot know.
  expect(own).not.toMatch(/will stop the same way/)
  expect(own).toMatch(/running it again may pass/)
  // With a recorded usual duration it says which cause is likelier.
  expect(timeLimitReason({ command: 'npm', args: ['test'] }, 15 * 60_000, 15 * 60_000, '', { usualMs: 150_000 })).toMatch(/It usually takes about 3 min, so this execution hung or was starved by other work on the machine; running it again may pass\./)
  expect(timeLimitReason({ command: 'npm', args: ['test'] }, 15 * 60_000, 15 * 60_000, '', { usualMs: 13 * 60_000 })).toMatch(/It usually takes about 13 min, close to its limit: give this verification command a longer timeout \(timeoutMs\)/)
  // Machine sleep that was left out is said, before the last output.
  expect(timeLimitReason({ command: 'npm', args: ['test'] }, 15 * 60_000, 15 * 60_000, 'ok 3', { suspendedMs: 16 * 60_000, suspensions: 2 })).toMatch(/The machine was suspended 2 times \(16 min in total\) while this ran; that time was not counted against the limit\. Last output: ok 3$/)
})

it.skipIf(process.platform === 'win32')('names the signal when something outside the runner killed the command', async () => {
  initializePipeline(context, change)
  const receipt = await verifyPipeline(context, request('process.kill(process.pid, "SIGKILL"); setInterval(() => {}, 1000)'))
  expect(receipt.commands[0]).toMatchObject({ exitCode: -1, outcome: 'failed' })
  expect(receipt.reason).toContain('killed by SIGKILL from outside the runner')
})

it('stops a command that entered watch mode at its prompt and says how to run it once', async () => {
  initializePipeline(context, change)
  const started = Date.now()
  const receipt = await verifyPipeline(context, request('console.log("PASS test/a.test.js"); console.log("Watch Usage"); console.log(" › Press w to show more."); setInterval(() => {}, 1000)'))
  expect(Date.now() - started).toBeLessThan(20_000)
  expect(receipt.commands[0]).toMatchObject({ exitCode: -1, outcome: 'failed' })
  expect(receipt.reason).toContain('watch mode')
  expect(receipt.reason).toMatch(/--watchAll=false|vitest run/)
})

it('runs a watch-mode test script once with the runner\'s own switch', () => {
  const cwd = mkdtempSync(path.join(os.tmpdir(), 'watch-'))
  const scripts = (value: Record<string, string>) => writeFileSync(path.join(cwd, 'package.json'), JSON.stringify({ scripts: value }))
  scripts({ test: 'jest --watchAll', 'test:w': 'vitest --watch', plain: 'node --test' })
  expect(runOnceArguments('npm', ['test'], cwd)).toEqual(['--', '--watchAll=false', '--watch=false'])
  expect(runOnceArguments('yarn', ['test'], cwd)).toEqual(['--watchAll=false', '--watch=false'])
  expect(runOnceArguments('npm', ['run', 'test:w'], cwd)).toEqual(['--', '--run'])
  expect(runOnceArguments('npm', ['run', 'plain'], cwd)).toEqual([])
  expect(runOnceArguments('npm', ['test', '--', '--ci'], cwd)).toEqual([])
  expect(runOnceArguments('node', ['test.js'], cwd)).toEqual([])
  rmSync(cwd, { recursive: true, force: true })
})

it('tells a tool that never started from a test that went silent', async () => {
  expect(producedOwnOutput('\n> e2e\n> playwright test\n\n')).toBe(false)
  expect(producedOwnOutput('\n> test\n> node --test\n✔ smoke\n')).toBe(true)
})

it('runs a yarn, pnpm or bun the host lacks through npx at the pinned version', () => {
  const cwd = mkdtempSync(path.join(os.tmpdir(), 'pm-'))
  writeFileSync(path.join(cwd, 'package.json'), JSON.stringify({ packageManager: 'yarn@1.22.22' }))
  // POSIX: `PATH` is ':'-separated; a Windows host's temp dir (C:\\...) cannot be a POSIX PATH entry.
  if (process.platform !== 'win32') {
    const bin = path.join(cwd, 'bin'); mkdirSync(bin)
    expect(packageManagerFallback('yarn', cwd, { PATH: bin }, 'darwin')).toEqual(['--yes', 'yarn@1.22.22'])
    expect(packageManagerFallback('pnpm', cwd, { PATH: bin }, 'darwin')).toEqual(['--yes', 'pnpm@latest'])
    writeFileSync(path.join(bin, 'yarn'), '')
    expect(packageManagerFallback('yarn', cwd, { PATH: bin }, 'darwin')).toBeNull()
  }
  expect(packageManagerFallback('npm', cwd, { PATH: '' }, 'darwin')).toBeNull()
  expect(packageManagerFallback('/opt/yarn', cwd, { PATH: '' }, 'darwin')).toBeNull()
  // Windows: `Path` is ';'-separated and only the .cmd/.exe shim runs.
  const winBin = path.join(cwd, 'win-bin'); mkdirSync(winBin); writeFileSync(path.join(winBin, 'yarn'), '')
  expect(packageManagerFallback('yarn', cwd, { Path: `C:\\Windows;${winBin}` }, 'win32')).toEqual(['--yes', 'yarn@1.22.22'])
  writeFileSync(path.join(winBin, 'yarn.cmd'), '')
  expect(packageManagerFallback('yarn', cwd, { Path: `C:\\Windows;${winBin}` }, 'win32')).toBeNull()
  rmSync(cwd, { recursive: true, force: true })
})

it('runs project commands with the project .venv activated', () => {
  const cwd = mkdtempSync(path.join(os.tmpdir(), 'venv-'))
  expect(activateProjectVirtualEnv({ PATH: '/usr/bin' }, cwd, 'darwin')).toEqual({ PATH: '/usr/bin' })
  mkdirSync(path.join(cwd, '.venv', 'bin'), { recursive: true }); writeFileSync(path.join(cwd, '.venv', 'bin', 'python'), '')
  expect(activateProjectVirtualEnv({ PATH: '/usr/bin' }, cwd, 'darwin')).toEqual({ PATH: `${path.join(cwd, '.venv', 'bin')}:/usr/bin`, VIRTUAL_ENV: path.join(cwd, '.venv') })
  expect(activateProjectVirtualEnv({ PATH: '/usr/bin', VIRTUAL_ENV: '/elsewhere' }, cwd, 'darwin')).toEqual({ PATH: '/usr/bin', VIRTUAL_ENV: '/elsewhere' })
  // Windows: the venv's executables live in .venv\Scripts, PATH (spelled Path) is ';'-separated.
  expect(activateProjectVirtualEnv({ Path: 'C:\\Windows' }, cwd, 'win32')).toEqual({ Path: 'C:\\Windows' })
  mkdirSync(path.join(cwd, '.venv', 'Scripts'), { recursive: true }); writeFileSync(path.join(cwd, '.venv', 'Scripts', 'python.exe'), '')
  expect(activateProjectVirtualEnv({ Path: 'C:\\Windows' }, cwd, 'win32')).toEqual({ Path: `${path.join(cwd, '.venv', 'Scripts')};C:\\Windows`, VIRTUAL_ENV: path.join(cwd, '.venv') })
  rmSync(cwd, { recursive: true, force: true })
})

it('names a command that could not start', async () => {
  initializePipeline(context, change)
  const receipt = await verifyPipeline(context, { kind: 'full', commands: context.repositories.map(repo => ({ repositoryId: repo.id, command: path.join(os.tmpdir(), 'specrails-no-such-binary'), args: [] })) })
  expect(receipt.commands[0]).toMatchObject({ exitCode: -1, outcome: 'failed' })
  expect(receipt.reason).toContain('could not start')
  expect(receipt.reason).toContain('`specrails-no-such-binary` is not installed or not on PATH')
  expect(receipt.reason).toMatch(/retry verification/)
})

it('keeps the generic reason for a command that failed on its own', async () => {
  initializePipeline(context, change)
  const receipt = await verifyPipeline(context, request('process.exit(3)'))
  expect(receipt.commands[0]).toMatchObject({ exitCode: 3 })
  expect(receipt.commands[0]).not.toHaveProperty('terminationReason')
  expect(receipt.reason).toBe('A verification command failed')
})

it('pages redacted evidence after worktree removal and rejects cross-section cursors', async () => {
  initializePipeline(context, change)
  const receipt = await verifyPipeline(context, request('process.stdout.write("🙂".repeat(20000)); process.stderr.write("diagnostic")'))
  const id = receipt.commands[0]!.evidenceId!
  expect(receipt.commands[0]).not.toHaveProperty('stdout')
  const first = readVerificationEvidence(context, { id, section: 'stdout' })
  expect(first).toMatchObject({ available: true, byteCount: 65536, truncated: true })
  const nextCursor = (first as { nextCursor: string }).nextCursor
  expect(readVerificationEvidence(context, { id, section: 'stdout', cursor: nextCursor })).toMatchObject({ byteCount: 14464, truncated: false })
  expect(() => readVerificationEvidence(context, { id, section: 'stderr', cursor: nextCursor })).toThrow('cursor')
  expect(() => readVerificationEvidence(context, { id, section: 'stdout', sourceId: 'a'.repeat(64) })).toThrow()
  for (const repo of context.repositories) rmSync(repo.path, { recursive: true })
  expect(readVerificationEvidence(context, { id, section: 'stderr' })).toMatchObject({ text: 'diagnostic' })
  expect(readVerificationEvidence({ ...context, runId: 'other' }, { id })).toMatchObject({ available: false })
})


it('keeps independence, resource, repository and group barriers in baseline order', () => {
  const command = (repositoryId: string, independentGroup = 'group', resources: string[] | undefined = []) => ({ repositoryId, command: 'test', args: [], policy: { independentGroup, resources } })
  const a = command('front'), b = command('back'), c = command('third', 'other'), d = { ...command('fourth'), policy: undefined }, e = command('fifth')
  expect(verificationWaves([a, b, c, d, e], 4)).toEqual([[a, b], [c], [d], [e]])
  expect(verificationWaves([a, a, b], 4)).toEqual([[a], [a, b]])
  const shared = command('front', 'group', ['db']), conflict = command('back', 'group', ['db'])
  expect(verificationWaves([shared, conflict], 4)).toEqual([[shared], [conflict]])
  expect(verificationWaves([a, { ...b, policy: { independentGroup: 'group' } }], 4)).toEqual([[a], [{ ...b, policy: { independentGroup: 'group' } }]])
})

it('reuses only current successful host snapshots and detects changed ignored dependencies', async () => {
  context = validatePipelineContext(context)
  initializePipeline(context, change)
  const repo = context.repositories[0]!
  write(path.join(repo.path, '.gitignore'), 'build/\nnode_modules/\n')
  write(path.join(repo.path, 'node_modules/fixture/index.js'), 'module.exports = 1')
  const command = { repositoryId: repo.id, key: 'check', command: realpathSync(process.execPath), args: ['-e', 'process.stdout.write("success")'], policy: { reuse: 'snapshot-local' as const, deterministic: true, readOnly: true, inputs: ['code.js', 'node_modules'], toolchainInputs: [realpathSync(process.execPath)] } }
  expect(verificationSnapshot(context, command).eligible).toBe(true)
  const input = { kind: 'full', commands: [command], unverified: true }
  const first = await verifyPipeline(context, input)
  expect(first.commands[0]!.disposition).toBe('executed')
  const second = await verifyPipeline(context, input)
  expect(second.commands[0]).toMatchObject({ disposition: 'reused', durationMs: 0, reusedFrom: first.commands[0]!.evidenceId })
  expect(readVerificationEvidence(context, { id: second.commands[0]!.evidenceId, section: 'stdout' })).toMatchObject({ text: 'success' })
  write(path.join(repo.path, 'node_modules/fixture/index.js'), 'module.exports = 2')
  expect(inspectPipeline(context).verification.valid).toBe(false)
  expect((await verifyPipeline(context, input)).commands[0]!.disposition).toBe('executed')
  const missing = { ...command, policy: { ...command.policy, inputs: ['code.js'] } }
  expect(verificationSnapshot(context, missing)).toMatchObject({ eligible: false, reason: 'reuse-ineligible-dependencies-not-declared' })
  const failed = await verifyPipeline(context, { ...input, commands: [{ ...command, args: ['-e', 'process.exit(1)'] }] })
  expect(failed.valid).toBe(false)
  expect((await verifyPipeline(context, input)).commands[0]!.disposition).toBe('executed')
  // A success recorded under the previous environment policy is never reused, even with identical inputs.
  expect((await verifyPipeline(context, input)).commands[0]!.disposition).toBe('reused')
  const file = path.join(pipelineStateDirectory(context), 'state.json')
  const state = JSON.parse(readFileSync(file, 'utf8'))
  for (const recorded of state.verification.commands) recorded.environmentPolicy = 'isolated-transport-v1'
  write(file, JSON.stringify(state))
  expect((await verifyPipeline(context, input)).commands[0]!.disposition).toBe('executed')
  expect((await verifyPipeline(context, input)).commands[0]!.disposition).toBe('reused')
})

it('cancels the entire independent wave and its child process before returning a failed receipt', async () => {
  initializePipeline(context, change)
  const marker = path.join(root, 'orphan-marker')
  const commands = context.repositories.map((repo, index) => ({ repositoryId: repo.id, key: 'wave-' + index, label: 'Wave ' + index, command: process.execPath,
    args: ['-e', index === 0 ? 'setTimeout(()=>process.exit(7),250)' : `require('node:child_process').spawn(process.execPath,['-e',${JSON.stringify(`setTimeout(()=>require('node:fs').writeFileSync(${JSON.stringify(marker)},'orphan'),1000)`)}],{stdio:'inherit'}); setTimeout(()=>{},5000)`],
    policy: { independentGroup: 'test-wave', resources: [] },
  }))
  const events: string[] = []
  const receipt = await verifyPipeline(context, { kind: 'full', commands }, line => events.push(line), undefined, { maxConcurrency: 2 })
  expect(receipt.valid).toBe(false)
  expect(receipt.commands).toHaveLength(2)
  expect(receipt.commands.every(command => command.exitCode !== 0)).toBe(true)
  expect(receipt.commands[1]!.outcome).toBe('cancelled')
  await new Promise(resolve => setTimeout(resolve, 1100))
  expect(existsSync(marker)).toBe(false)
  expect(inspectPipeline(context).verification.valid).toBe(false)
})

it('reports check activity only after its evidence and receipt are persisted', async () => {
  context = validatePipelineContext(context)
  initializePipeline(context, change)
  const events: string[] = []
  const receipt = await verifyPipeline(context, request('process.exit(1)'), undefined, undefined, {
    async onEvidence(kind, payload) {
      const evidence = readVerificationEvidence(context, { id: String(payload.executionId) })
      expect(evidence.available).toBe(true)
      if (kind === 'check-invalidated') expect(inspectPipeline(context).verification.valid).toBe(false)
      events.push(kind)
    },
  })
  expect(receipt.valid).toBe(false)
  expect(events).toEqual(['check-started', 'check-finished', 'check-invalidated'])
})

describe('verification self-mutation', () => {
  const manifest = (repositories: Record<string, Array<[string, string]>>): CandidateManifest => ({ schemaVersion: 1, scopeHash: 'scope', repositories: Object.entries(repositories).map(([id, files]) => ({ id, path: '/' + id, files })) })
  it('diffs added, modified and removed files per repository, sorted by repository then path', () => {
    const before = manifest({ web: [['a.js', '1'], ['b.js', '1'], ['same.js', 'x']], api: [['gone.ts', '1']] })
    const after = manifest({ web: [['b.js', '2'], ['same.js', 'x'], ['c.js', '1']], api: [], docs: [['new.md', '1']] })
    expect(diffCandidateManifests(before, after)).toEqual([
      { repositoryId: 'api', path: 'gone.ts', change: 'removed' }, { repositoryId: 'docs', path: 'new.md', change: 'added' },
      { repositoryId: 'web', path: 'a.js', change: 'removed' }, { repositoryId: 'web', path: 'b.js', change: 'modified' }, { repositoryId: 'web', path: 'c.js', change: 'added' },
    ])
    expect(diffCandidateManifests(before, before)).toEqual([])
  })

  it('bounds the recorded files, keeps the generic reason without manifests and names a failed command first', () => {
    const receipt = (exitCode: number): VerificationReceipt => ({ id: 'r', kind: 'full', scopeHash: 's', candidateHash: 'c', completedAt: '', valid: exitCode === 0,
      commands: [{ repositoryId: 'web', command: 'npm', args: ['test'], cwd: '/web', environmentHash: '', environmentKeys: [], environmentOverrideKeys: [], environmentOverridesHash: '', exitCode, durationMs: 1, output: '', disposition: 'executed' },
        { repositoryId: 'web', key: 'lint', command: 'npm', args: ['run', 'lint'], cwd: '/web', environmentHash: '', environmentKeys: [], environmentOverrideKeys: [], environmentOverridesHash: '', exitCode: 0, durationMs: 0, output: '', disposition: 'reused' }] })
    expect(candidateChangedReceipt(receipt(0), undefined, undefined)).toMatchObject({ valid: false, reason: 'Candidate changed during verification' })
    const many = manifest({ web: Array.from({ length: 205 }, (_, index): [string, string] => [`gen/${String(index).padStart(3, '0')}.js`, 'new']) })
    const marked = candidateChangedReceipt(receipt(1), manifest({ web: [] }), () => many)
    expect(marked.selfMutation).toMatchObject({ omittedFiles: 5, commands: [{ repositoryId: 'web', label: 'npm test' }] })
    expect(marked.selfMutation!.files).toHaveLength(200)
    expect(marked.reason).toBe('A verification command failed. Verification commands modified 205 candidate files: gen/000.js, gen/001.js, gen/002.js and 202 more')
    expect(candidateChangedReceipt(marked, undefined, () => { throw new Error('not read again') })).toEqual(marked)
    expect(describeModifiedFiles({ files: [{ repositoryId: 'web', path: 'a.js', change: 'added' }] })).toBe('1 candidate file: a.js')
  })
})

describe('finding locations (contract 5.9)', () => {
  it('keeps well-formed anchors and drops malformed ones without failing', () => {
    const out = sanitizeFindingLocations([
      { finding: 0, path: './src/a.ts', line: 3, endLine: 5 },
      { finding: 0, path: 'src/dup.ts' },
      { finding: 1, path: '/etc/passwd', line: 1 },
      { finding: 1, path: '../x.ts' },
      { finding: 2, path: 'src/b.ts', line: 0 },
      { finding: 9, path: 'src/c.ts', line: 1 },
      { finding: 3, path: 'src\\d.ts', line: 4, endLine: 2 },
      'nope',
    ], 4)
    expect(out).toEqual([
      { finding: 0, path: 'src/a.ts', line: 3, endLine: 5 },
      { finding: 2, path: 'src/b.ts' },
      { finding: 3, path: 'src/d.ts', line: 4 },
    ])
    expect(sanitizeFindingLocations(undefined, 3)).toEqual([])
  })
})

describe('requirementFromDescription', () => {
  it('freezes the description minus the intent block, never the hypothesis or its signals', () => {
    const intent = '## Intent (source of truth for why and for the outcome, never for how)\n\n### Problem\n\nPlayers cannot tell they improved.\n\n### How we will know\n\n- Players recognise improvement\n'
    expect(requirementFromDescription(`${intent}\n## Problem Statement\n\nShow the previous game next to the score.`, 'T')).toBe('## Problem Statement\n\nShow the previous game next to the score.')
    expect(requirementFromDescription(intent, 'Perceive your progress')).toBe('Perceive your progress')
    expect(requirementFromDescription('Plain idea', 'T')).toBe('Plain idea')
    expect(requirementFromDescription('', 'T')).toBe('T')
  })
})
