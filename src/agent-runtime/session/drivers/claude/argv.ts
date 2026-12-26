import type { McpServerSpec } from '../../domain/types.js'
import type { DriverOpenSpec } from '../../ports.js'
import { nativeSubagentsAllowed } from '../../domain/policy.js'

/** Tools that launch sub-agents in Claude Code; removed when policy disables sub-agents. */
export const CLAUDE_SUBAGENT_TOOLS = ['Agent', 'Task'] as const
/**
 * Claude Code tool search: with `ToolSearch` available, MCP tools are deferred
 * (only their names reach the prompt) and loaded on demand. A `--tools` list
 * that omits it disables deferral, and `--allowedTools` or `ENABLE_TOOL_SEARCH`
 * do not bring it back. Measured with a haiku replica of a Desktop session:
 * deferred connectors cut the mid-turn cache rewrite from 14.8k to 2.5k tokens.
 */
export const CLAUDE_TOOL_SEARCH_TOOL = 'ToolSearch'
export const CLAUDE_READ_ONLY_TOOLS = ['Read', 'Grep', 'Glob', CLAUDE_TOOL_SEARCH_TOOL] as const
/**
 * Built-in tools that change files or run commands. A read-only session that
 * allows native sub-agents also denies them: deny rules bind every sub-agent of
 * the session, including project-defined agents that name their own tools.
 */
export const CLAUDE_WRITE_TOOLS = ['Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'Bash'] as const

/**
 * The read-only tool set. Native sub-agents keep the parent's restriction
 * (verified live with Claude Code 2.1.309: a general-purpose sub-agent of a
 * `--tools Read,Grep,Glob,Agent` session saw only those tools and could not
 * write), so the sub-agent tool is offered when the policy allows them.
 * `Task` is the tool's legacy name; unknown names in `--tools` are ignored.
 */
export function claudeReadOnlyTools(policy: DriverOpenSpec['policy']): string[] {
  return [...CLAUDE_READ_ONLY_TOOLS, ...(nativeSubagentsAllowed(policy) ? CLAUDE_SUBAGENT_TOOLS : [])]
}

function mcpConfig(servers: readonly McpServerSpec[]): string {
  return JSON.stringify({
    mcpServers: Object.fromEntries(servers.map((server) => [server.name, server.url
      ? { type: 'http', url: server.url, ...(server.headers ? { headers: server.headers } : {}) }
      : { command: server.command, args: server.args ?? [], ...(server.env ? { env: server.env } : {}) }])),
  })
}

/**
 * Map an open spec + policy to Claude Code argv. Lists are passed as one
 * comma-separated argument (variadic flags would otherwise swallow later args).
 * `systemPromptFile` is used instead of an inline prompt when provided
 * (long prompts / Windows command-line limits). `wholeMessages` leaves out the
 * streaming of messages while they are written: `--include-partial-messages`
 * exists since Claude Code 1.0.109, before the other flags Core always passes.
 */
export function claudeArgs(spec: DriverOpenSpec, options: { systemPromptFile?: string; wholeMessages?: boolean } = {}): string[] {
  const policy = spec.policy
  const args = [
    '-p',
    '--input-format', 'stream-json',
    '--output-format', 'stream-json',
    '--verbose',
    '--replay-user-messages',
    ...(options.wholeMessages ? [] : ['--include-partial-messages']),
    '--setting-sources', 'project,local',
    '--model', spec.model,
  ]
  if (spec.effort) args.push('--effort', spec.effort)
  if (options.systemPromptFile) args.push('--system-prompt-file', options.systemPromptFile)
  else if (spec.systemPrompt) args.push('--system-prompt', spec.systemPrompt)

  if (policy.permissions === 'bypass') args.push('--dangerously-skip-permissions')
  else args.push('--permission-mode', policy.permissions === 'read-only' ? 'plan' : 'acceptEdits')

  if (policy.tools.mode === 'none') args.push('--tools', '')
  else if (policy.tools.mode === 'read-only') args.push('--tools', claudeReadOnlyTools(policy).join(','))
  if (policy.tools.allow?.length) args.push('--allowedTools', policy.tools.allow.join(','))
  const readOnlySubagents = policy.tools.mode === 'read-only' && nativeSubagentsAllowed(policy)
  const denied = [...new Set([...(policy.tools.deny ?? []), ...(!nativeSubagentsAllowed(policy) ? CLAUDE_SUBAGENT_TOOLS : []), ...(readOnlySubagents ? CLAUDE_WRITE_TOOLS : [])])]
  if (denied.length) args.push('--disallowedTools', denied.join(','))

  if (policy.mcp.servers.length) args.push('--mcp-config', mcpConfig(policy.mcp.servers))
  if (!policy.mcp.inheritUserScope) args.push('--strict-mcp-config')

  if (spec.providerSessionRef) args.push('--resume', spec.providerSessionRef)
  return args
}

/**
 * Environment for the Claude process. Native sub-agents run on another model
 * through `CLAUDE_CODE_SUBAGENT_MODEL` (verified live: a haiku parent ran a
 * sonnet sub-agent). Claude has no per-sub-agent effort.
 */
export function claudeEnv(policy: DriverOpenSpec['policy'], base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env = { ...base }
  delete env.CLAUDE_CODE_SUBAGENT_MODEL
  if (nativeSubagentsAllowed(policy) && policy.subagentRuntime.mode === 'native' && policy.subagentRuntime.model) env.CLAUDE_CODE_SUBAGENT_MODEL = policy.subagentRuntime.model
  return env
}

