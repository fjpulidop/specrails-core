/** What the agent that delegated reads of a sub-agent that is over. One that failed may have said something before. */
export function delegatedResult({ text, status, reason }: { text: string; status: string; reason?: string }): string {
  const said = text.trim()
  if (!said) return `It ended without a result (${reason ?? status}).`
  return status === 'failed' && reason ? `${said}\n\nIt failed before it finished: ${reason}` : said
}
