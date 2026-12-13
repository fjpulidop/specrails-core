import { describe, expect, it } from 'vitest'
import { blastRadiusCoverage, blastRadiusSection, countRequirements, coverageLabel, decisionCoverage, summaryDecisions, SUMMARY_DECISIONS_LIMIT, transcriptTurns } from './derivation-coverage.js'

const file = (path: string, repositoryId = 'repo') => ({ repositoryId, path })
const design = (radius: string, tail = '## Non-Goals\n- `src/out-of-radius.ts` is not a goal\n') => `# Design\n\n## Context\nMentions \`src/context-only.ts\`.\n\n## Blast radius\n${radius}\n${tail}`

describe('blast radius section', () => {
  it('ends at the next heading of the same or a higher level and keeps nested headings', () => {
    const section = blastRadiusSection('## Blast Radius\n- `a.ts`\n### Tests\n- `a.test.ts`\n## Rejected alternatives\n- `b.ts`\n')
    expect(section).toContain('a.test.ts')
    expect(section).not.toContain('b.ts')
  })

  it('accepts numbered and bold headings, ignores headings inside fences and reports a missing section', () => {
    expect(blastRadiusSection('### 3. **Blast radius**\n- `x.ts`')).toContain('x.ts')
    expect(blastRadiusSection('```md\n## Blast radius\n```\n- `x.ts`')).toBeUndefined()
    expect(blastRadiusSection('## Blast radius\n```\n## not a heading\n```\n- `y.ts`\n## Next')).toContain('y.ts')
    expect(blastRadiusSection('## Design\nNo radius.')).toBeUndefined()
  })
})

describe('blast radius coverage', () => {
  it('explains only files named inside the section', () => {
    const result = blastRadiusCoverage(design('- `src/a.ts`: why\n- src/b.ts — plain text'), [file('src/a.ts'), file('src/b.ts'), file('src/context-only.ts'), file('src/out-of-radius.ts')], false)
    expect(result.explained.map(item => item.path)).toEqual(['src/a.ts', 'src/b.ts'])
    expect(result.unexplained.map(item => item.path)).toEqual(['src/context-only.ts', 'src/out-of-radius.ts'])
  })

  it('matches whole paths only: no prefix, suffix or parent-directory confusion', () => {
    const result = blastRadiusCoverage(design('- `lib/src/a.ts`\n- `src/a.tsx`\n- `src/` (directory)\n- src/b.ts.'), [file('src/a.ts'), file('a.ts'), file('src/b.ts'), file('src/b.t')], false)
    expect(result.explained.map(item => item.path)).toEqual(['src/b.ts'])
  })

  it('handles spaces, unicode, markdown escapes, ./ prefixes and Windows separators', () => {
    const decomposed = 'docs/café.md'
    const result = blastRadiusCoverage(design('- `docs/my file.md`\n- docs/café.md\n- my\\_module\\_name.ts\n- `./scripts/run.sh`\n- `tools\\gen.js`'),
      [file('docs/my file.md'), file(decomposed), file('my_module_name.ts'), file('scripts/run.sh'), file('tools/gen.js'), file('my file.md')], false)
    expect(result.unexplained.map(item => item.path)).toEqual(['my file.md'])
  })

  it('accepts bare or repository-qualified paths with several repositories and labels them by repository', () => {
    const files = [file('src/a.ts', 'api'), file('src/a.ts', 'web'), file('README.md', 'web'), file('lib/x.ts', 'api')]
    const result = blastRadiusCoverage(design('- `web/README.md`\n- `api:lib/x.ts`\n- `src/a.ts` in both'), files, true)
    expect(result.unexplained).toEqual([])
    const partial = blastRadiusCoverage(design('- `web/README.md`'), files, true)
    expect(partial.unexplained.map(item => coverageLabel(item, true))).toEqual(['api:src/a.ts', 'web:src/a.ts', 'api:lib/x.ts'])
    expect(coverageLabel(file('src/a.ts'), false)).toBe('src/a.ts')
  })

  it('reports every file unexplained without a Blast radius section', () => {
    expect(blastRadiusCoverage('## Design\n- `src/a.ts`\n', [file('src/a.ts')], false).unexplained).toHaveLength(1)
    expect(blastRadiusCoverage('', [file('src/a.ts')], false).explained).toEqual([])
  })
})

describe('blast radius coverage by directory', () => {
  const files = ['assets/audio/a.ogg', 'assets/audio/sub/b.ogg', 'assets/img/c.png', 'src/game.ts', 'assets.md'].map(path => ({ repositoryId: 'app', path }))
  const folded = [{ repositoryId: 'app', path: 'assets/audio/' }]
  it('explains the files under a directory the manifest folded when the section names it, and reports them apart', () => {
    const coverage = blastRadiusCoverage('## Blast radius\n- `assets/audio/` — the new sound effects\n- `assets/img/` — art\n- `src/game.ts` — plays them\n', files, false, folded)
    expect(coverage.explained.map(file => file.path)).toEqual(['assets/audio/a.ogg', 'assets/audio/sub/b.ogg', 'src/game.ts'])
    expect(coverage.byDirectory.map(file => file.path)).toEqual(['assets/audio/a.ogg', 'assets/audio/sub/b.ogg'])
    // A directory the manifest listed file by file never stands for them.
    expect(coverage.unexplained.map(file => file.path)).toEqual(['assets/img/c.png', 'assets.md'])
  })
  it('needs the trailing slash, accepts a glob after it and a repository prefix, and keeps repositories apart', () => {
    expect(blastRadiusCoverage('## Blast radius\n- `assets/audio`\n', files, false, folded).explained).toEqual([])
    expect(blastRadiusCoverage('## Blast radius\n- `assets/audio/**` — sounds\n', files, false, folded).byDirectory).toHaveLength(2)
    expect(blastRadiusCoverage('## Blast radius\n- `app:assets/audio/` — sounds\n', files, true, folded).byDirectory).toHaveLength(2)
    expect(blastRadiusCoverage('## Blast radius\n- `assets/audio/` — sounds\n', files, true, [{ repositoryId: 'web', path: 'assets/audio/' }]).explained).toEqual([])
  })
  it('explains nothing by directory when the manifest folded none', () => {
    expect(blastRadiusCoverage('## Blast radius\n- `assets/audio/` — sounds\n', files, false).explained).toEqual([])
  })
})

describe('derivation counters', () => {
  it('counts added and modified requirements, never removed ones or fenced examples', () => {
    const spec = '## ADDED Requirements\n### Requirement: One\nx\n### Requirement: Two\nx\n```\n### Requirement: Fenced\n```\n## MODIFIED Requirements\n### Requirement: Three\nx\n## REMOVED Requirements\n### Requirement: Gone\n## Notes\n### Requirement: Stray\n'
    expect(countRequirements([spec, '## ADDED Requirements\n### Requirement: Four\n'])).toEqual({ added: 3, modified: 1 })
    expect(countRequirements([])).toEqual({ added: 0, modified: 0 })
  })

  it('reads transcriptTurns only from leading front matter', () => {
    expect(transcriptTurns('---\nsource: flow\ntranscriptTurns: 18\n---\n# Summary\n')).toBe(18)
    expect(transcriptTurns('# Summary\ntranscriptTurns: 4\n')).toBe(0)
    expect(transcriptTurns('---\ntranscriptTurns: many\n---\n')).toBe(0)
    expect(transcriptTurns('')).toBe(0)
  })
})

describe('session decisions', () => {
  const summary = '---\ntranscriptTurns: 4\n---\n# Intent conversation summary\n\n## User messages\n\n1. do it\n- a bullet that is not a decision\n\n## Decisions\n\n- [2026-01-01 10:00 UTC] dens are never far apart\n- gates do not save the game\n  while they are open\n* the bats take turns\n\nA closing remark.\n\n## Later\n- not a decision\n'
  it('numbers the bullets under the summary\'s Decisions heading in order, joining continuation lines', () => {
    expect(summaryDecisions(summary)).toEqual([
      { id: 'D-001', text: '[2026-01-01 10:00 UTC] dens are never far apart' },
      { id: 'D-002', text: 'gates do not save the game while they are open' },
      { id: 'D-003', text: 'the bats take turns' },
    ])
  })
  it('finds none without the section, ignores one inside a fence, and bounds a long list and a long decision', () => {
    expect(summaryDecisions('# Summary\n\n## User messages\n- x\n')).toEqual([])
    expect(summaryDecisions('```\n## Decisions\n- fake\n```\n')).toEqual([])
    const many = summaryDecisions('## Decisions\n' + Array.from({ length: SUMMARY_DECISIONS_LIMIT + 5 }, (_, index) => `- decision ${index}`).join('\n') + '\n')
    expect(many).toHaveLength(SUMMARY_DECISIONS_LIMIT)
    expect(many.at(-1)!.id).toBe('D-' + SUMMARY_DECISIONS_LIMIT)
    expect(summaryDecisions('## Decisions\n- ' + 'x'.repeat(2000) + '\n')[0]!.text.length).toBeLessThanOrEqual(601)
  })
  it('keeps the ids the host gave, so a summary that had to leave its first decisions out names the rest the same', () => {
    expect(summaryDecisions('## Decisions\n- D-041 [2026-01-01 10:00 UTC] gates do not save\n- D-42: the bats take turns\n- one the host did not number\n- D-041 a repeated id\n- D-0 not an id\n')).toEqual([
      { id: 'D-041', text: '[2026-01-01 10:00 UTC] gates do not save' },
      { id: 'D-042', text: 'the bats take turns' },
      { id: 'D-043', text: 'one the host did not number' },
      { id: 'D-044', text: 'a repeated id' },
      { id: 'D-045', text: 'D-0 not an id' },
    ])
  })

  it('accounts for a decision only when the design\'s Decisions section cites its id as a whole', () => {
    const decisions = summaryDecisions(summary)
    const cited = decisionCoverage('# Design\nD-001 mentioned outside the section.\n\n## Decisions\n- D-002: `route/gates-do-not-save`\n- d-3 — design\n- D-0010: another\n\n## Non-Goals\n- D-001\n', decisions)
    expect(cited.accounted.map(item => item.id)).toEqual(['D-002', 'D-003'])
    expect(cited.unaccounted.map(item => item.id)).toEqual(['D-001'])
    expect(decisionCoverage('# Design\n## Blast radius\n- D-001 D-002 D-003\n', decisions).accounted).toEqual([])
    expect(decisionCoverage('## Decisions\n- XD-001, D-0012 and D-002x\n', decisions).accounted.map(item => item.id)).toEqual(['D-002'])
  })
})
