#!/usr/bin/env node
// Opt-in live re-capture of the session driver fixtures (never run in CI).
//
//   SPECRAILS_LIVE_PROVIDER_SMOKE=1 node scripts/capture-session-fixtures.mjs [claude|codex|all|<fixture>] [--out <dir>]
//
// Runs the real provider CLIs with cheap models against an empty temporary
// workspace, records every stdin/stdout line with relative timestamps, and
// writes sanitized transcripts (`{t, dir, json}` per line) that the fixture
// replayer and the driver tests consume. Costs a few cents per run.
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, hostname, tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

if (process.env.SPECRAILS_LIVE_PROVIDER_SMOKE !== '1') {
  console.error('Refusing to call paid providers: set SPECRAILS_LIVE_PROVIDER_SMOKE=1 to capture fixtures.')
  process.exit(2)
}

const which = process.argv[2] ?? 'all'
const outIndex = process.argv.indexOf('--out')
const outDir = outIndex > 0 ? path.resolve(process.argv[outIndex + 1]) : fileURLToPath(new URL('../src/agent-runtime/session/testing/fixtures/', import.meta.url))
const claudeModel = process.env.CAPTURE_CLAUDE_MODEL ?? 'haiku'
const codexModel = process.env.CAPTURE_CODEX_MODEL ?? 'gpt-5.6-luna'
mkdirSync(outDir, { recursive: true })

function sanitize(text, workspace) {
  return text
    .split(workspace).join('<TMP>')
    // Claude Code names a folder of its own after the workspace's path.
    .split(workspace.replace(/[^A-Za-z0-9]/g, '-')).join('<TMP>')
    .split(tmpdir()).join('<TMP>')
    .split(homedir()).join('<HOME>')
    .split(hostname()).join('<HOST>')
    .replace(/"installationId":"[^"]*"/g, '"installationId":"<ID>"')
    .replace(/"credential_expires_at":"[^"]*"/g, '"credential_expires_at":"<DATE>"')
    // The message's id again, in each of its pieces: the scan for secrets takes it for a key.
    .replace(/"api_message_id":"[^"]*"/g, '"api_message_id":"<ID>"')
}

// `options.files` are written to the workspace first. `options.drop(json)` leaves out output frames that carry account
// or machine data and that the tests of the fixture do not need.
function record(name, command, args, script, endAtMs, options = {}) {
  if (!['all', command, name].includes(which)) return Promise.resolve()
  return new Promise((resolve) => {
    const workspace = mkdtempSync(path.join(tmpdir(), 'session-capture-'))
    for (const [file, content] of Object.entries(options.files ?? {})) writeFileSync(path.join(workspace, file), content)
    const rows = []
    const t0 = Date.now()
    const child = spawn(command, args, { cwd: workspace, stdio: ['pipe', 'pipe', 'pipe'], detached: process.platform !== 'win32' })
    let buffer = ''
    const write = (json) => { rows.push({ t: Date.now() - t0, dir: 'in', json }); child.stdin.write(`${JSON.stringify(json)}\n`) }
    const control = (json) => rows.push({ t: Date.now() - t0, dir: 'ctl', json })
    const handlers = []
    child.stdout.on('data', (chunk) => {
      buffer += chunk
      let index
      while ((index = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, index); buffer = buffer.slice(index + 1)
        if (!line.trim()) continue
        let json = null
        try { json = JSON.parse(line) } catch { rows.push({ t: Date.now() - t0, dir: 'out', raw: line }); continue }
        if (!options.drop?.(json)) rows.push({ t: Date.now() - t0, dir: 'out', json })
        for (const handler of handlers) handler(json)
      }
    })
    const finish = (why) => {
      control({ end: why })
      writeFileSync(path.join(outDir, `${name}.jsonl`), sanitize(rows.map((row) => JSON.stringify(row)).join('\n') + '\n', workspace))
      rmSync(workspace, { recursive: true, force: true })
      console.log(`${name}: ${rows.length} rows (${why})`)
      resolve()
    }
    child.on('exit', (code, signal) => setTimeout(() => finish(`exit code=${code} sig=${signal}`), 200))
    setTimeout(() => { try { process.kill(-child.pid, 'SIGKILL') } catch { child.kill('SIGKILL') } }, endAtMs)
    script({ write, control, onFrame: (handler) => handlers.push(handler), kill: () => { control({ kill: 'SIGTERM-group' }); try { process.kill(-child.pid, 'SIGTERM') } catch { child.kill('SIGTERM') } }, end: () => { control({ closeStdin: true }); child.stdin.end() } })
  })
}

const claudeArgs = (extra = []) => ['-p', '--model', claudeModel, '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--dangerously-skip-permissions', '--setting-sources', 'project,local', '--replay-user-messages', '--include-partial-messages', ...extra]
const user = (uuid, content) => ({ type: 'user', uuid, message: { role: 'user', content }, parent_tool_use_id: null, session_id: '' })

async function captureClaude() {
  await record('claude-bg-complete', 'claude', claudeArgs(), ({ write }) => {
    setTimeout(() => write(user('u1', 'Use the Agent tool with run_in_background=true to launch ONE general-purpose subagent. Its task: run the bash command `sleep 30 && echo SUBDONE` and report the output. After launching it, reply only LAUNCHED and end your turn. When you are notified it finished, reply with one line summarizing its result.')), 500)
  }, 150_000)
  await record('claude-fg', 'claude', claudeArgs(), ({ write, end }) => {
    setTimeout(() => write(user('u1', 'Use the Agent tool (foreground, NOT background) to launch ONE general-purpose subagent whose task is: run `echo FGDONE` with bash and report the output. Then reply with one line.')), 500)
    setTimeout(end, 80_000)
  }, 90_000)
  await record('claude-disallowed', 'claude', claudeArgs(['--disallowedTools', 'Agent,Task']), ({ write, end }) => {
    setTimeout(() => write(user('u1', 'Use the Agent tool to launch a subagent that runs `echo X`. If the Agent tool is not available, say exactly NO_AGENT_TOOL and list the tool names you have.')), 500)
    setTimeout(end, 50_000)
  }, 60_000)
  // Interrupt delivery: q1 queued behind a running turn, then a stop plus i1 with priority `now`.
  await record('claude-interrupt-now', 'claude', claudeArgs(['--strict-mcp-config']), ({ write, onFrame, end }) => {
    let stage = 0; let results = 0
    onFrame((frame) => {
      if (frame.type === 'result' && ++results >= 3) end()
      if (stage === 0 && frame.type === 'assistant' && frame.message?.content?.some((block) => block.type === 'tool_use')) {
        stage = 1
        setTimeout(() => {
          write(user('q1', 'Reply with exactly: Q-OK'))
          setTimeout(() => { write({ type: 'control_request', request_id: 'r1', request: { subtype: 'interrupt' } }); write({ ...user('i1', 'Reply with exactly: I-OK'), priority: 'now' }) }, 300)
        }, 1_500)
      }
    })
    setTimeout(() => write(user('u1', 'Use the Bash tool to run exactly `sleep 25`, then reply with exactly: A-DONE')), 500)
  }, 120_000)
  // Text, a call, text, a call, text: what the main agent streams.
  await record('claude-streamed', 'claude', claudeArgs(['--strict-mcp-config', '--tools', 'Read']), ({ write, onFrame, end }) => {
    onFrame((frame) => { if (frame.type === 'result') end() })
    write(user('u1', 'Do this in order and do not skip the text between the steps. 1) Write one short sentence that says what you are going to look at. 2) Read notes.md. 3) Write one short sentence with what you found. 4) Read prices.md. 5) Write the answer: a short paragraph about the booking app, a list of the three prices and a code block in JavaScript that adds them up.'))
  }, 60_000, {
    drop: (json) => json.type === 'rate_limit_event',
    files: {
      'notes.md': '# Booking app\n\n- Opening hours: 9:00 to 18:00, Monday to Friday.\n- A booking can be cancelled up to 24 hours before.\n- Prices are in prices.md.\n',
      'prices.md': '# Prices\n\n| Service | Price |\n| --- | --- |\n| Short visit | 20 |\n| Long visit | 45 |\n| Group visit | 90 |\n',
    },
  })
}

async function captureCodex() {
  const codex = (name, extra, prompts, endAtMs) => record(name, 'codex', [...extra, 'app-server', '--listen', 'stdio://'], ({ write, onFrame }) => {
    let id = 0; let thread = null; let next = 0
    const rpc = (method, params) => write({ id: ++id, method, params })
    const turn = () => { if (next < prompts.length) rpc('turn/start', { threadId: thread, input: [{ type: 'text', text: prompts[next++], text_elements: [] }], model: codexModel, effort: 'low' }) }
    onFrame((frame) => {
      if (frame.id === 1 && frame.result) { write({ method: 'initialized' }); rpc('thread/start', { model: codexModel, cwd: process.cwd(), approvalPolicy: 'never', sandbox: 'workspace-write' }) }
      else if (frame.id === 2 && frame.result) { thread = frame.result.thread.id; turn() }
      else if (frame.method === 'turn/completed' && frame.params?.threadId === thread) setTimeout(turn, 1_500)
      else if (frame.id !== undefined && frame.method) write({ id: frame.id, result: /requestApproval/.test(frame.method) ? { decision: 'decline' } : {} })
    })
    rpc('initialize', { clientInfo: { name: 'specrails_capture', title: 'Specrails capture', version: '1' }, capabilities: { experimentalApi: true } })
  }, endAtMs)
  await codex('codex-multi-wait', [], ["Use your multi-agent tools: spawn TWO sub-agents in parallel. Agent A must run the shell command 'sleep 15 && echo A_DONE'. Agent B must run 'sleep 30 && echo B_DONE'. Wait for both to finish, then reply with one line containing both outputs."], 160_000)
  await codex('codex-spawn-nowait', [], ["Call your spawn_agent tool exactly once to create a sub-agent whose task is: run the shell command 'sleep 35 && echo LATE_DONE' and report its output. You MUST NOT call wait, and you MUST NOT run any shell command yourself. Right after spawn_agent returns, reply only LAUNCHED and end your turn.", 'Now call wait on the sub-agent you spawned earlier and report its final message in one line.'], 130_000)
  // Interrupt delivery: turn/interrupt mid-turn, then turn/start with the correction once the turn completed.
  await record('codex-0160-interrupt-then-start', 'codex', ['-c', 'features.multi_agent=false', 'app-server', '--listen', 'stdio://'], ({ write, onFrame, end }) => {
    let id = 0; let thread = null; let turnId = null; let stage = 0
    const rpc = (method, params) => write({ id: ++id, method, params })
    const text = (value) => [{ type: 'text', text: value, text_elements: [] }]
    onFrame((frame) => {
      if (frame.id === 1 && frame.result) { write({ method: 'initialized' }); rpc('thread/start', { model: codexModel, cwd: process.cwd(), approvalPolicy: 'never', sandbox: 'workspace-write' }) }
      else if (frame.id === 2 && frame.result) { thread = frame.result.thread.id; rpc('turn/start', { threadId: thread, clientUserMessageId: 'u1', input: text('Run the shell command `sleep 30 && echo slept` (wait for it to finish), then reply with exactly: A-DONE'), model: codexModel, effort: 'low' }) }
      else if (frame.method === 'turn/started' && frame.params?.threadId === thread && stage === 0) { turnId = frame.params.turn.id; stage = 1; setTimeout(() => rpc('turn/interrupt', { threadId: thread, turnId }), 6_000) }
      else if (frame.method === 'turn/completed' && frame.params?.threadId === thread) {
        if (stage === 1) { stage = 2; rpc('turn/start', { threadId: thread, clientUserMessageId: 'i1', input: text('Reply with exactly: I-OK'), model: codexModel, effort: 'low' }) } else end()
      }
    })
    rpc('initialize', { clientInfo: { name: 'specrails_capture', title: 'Specrails capture', version: '1' }, capabilities: { experimentalApi: true } })
  }, 120_000, { drop: (json) => /^(account\/|hook\/|mcpServer\/|remoteControl\/|turn\/moderationMetadata)/.test(json.method ?? '') })
  await codex('codex-disabled', ['-c', 'features.multi_agent=false'], ["If you have a tool to spawn sub-agents, use it to run 'echo X'. If you do not have one, reply exactly NO_AGENT_TOOL and list your tool names."], 70_000)
}

await captureClaude()
await captureCodex()
console.log(`Fixtures written to ${outDir}. Review them, run the driver tests, and update reference/provider-findings.md if behaviour changed.`)
