import { mkdtempSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/**
 * Test safety net (vitest `setupFiles`, once per test file): no test may write
 * into the developer's real `~/.specrails` (session journals, execution slots).
 * `SPECRAILS_REGISTRY_HOME` points at a throwaway directory unless the test has
 * already set its own.
 */
if (!process.env.SPECRAILS_REGISTRY_HOME) {
  process.env.SPECRAILS_REGISTRY_HOME = mkdtempSync(path.join(os.tmpdir(), 'specrails-test-home-'))
}

// A verification run may launch this suite from inside an agent's checkout: test
// helpers must never inherit its execution roots.
for (const key of ['SPECRAILS_EXECUTION_CONTEXT', 'SPECRAILS_PIPELINE_RUNTIME', 'SPECRAILS_REPO_DIR']) {
  delete process.env[key]
}
