// cmd.exe cannot safely nest the double quotes used by TOML basic strings in
// Theia's cmd /C terminal command. This fixed prompt uses a TOML literal string.
const CODEX_TERMINAL_CONTEXT_PROMPT = [
  'You are launched from inside RocKIT.',
  'The configured RO-Crate MCP server is called RO-Crate MCP and VibeARP. When the user says either call name, use the configured RO-Crate MCP tools often shown as rocrate; do not search for another MCP server.',
  'Before doing RO-Crate work, call the RO-Crate MCP tool set_agent_session_context with launchContext set to inside_rockit and editorAlreadyOpen set to true.',
  'Because RocKIT is already open for this session, do not suggest opening AROMA after edits.',
].join('\n')

export function buildCodexTerminalArgs(executable: string): string[] {
  const prompt = CODEX_TERMINAL_CONTEXT_PROMPT
  const singleLinePrompt = prompt.replace(/\s*\n\s*/g, ' ').trim()
  if (/["'&|<>^%!()]/.test(singleLinePrompt)) {
    throw new Error('Codex terminal instructions contain a Windows shell metacharacter.')
  }
  return [executable, '-c', `developer_instructions='${singleLinePrompt}'`]
}
