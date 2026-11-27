# ACP provider probe matrix · #27724 checkpoint 0

Evidence from the checkpoint 0 probe round. Probes ran on this VM only; each
later checkpoint or provider task should append its own round with platform
and date.

- **Date:** 2026-11-27 · **OS:** Linux x64 (`linux 6.x`, Node v24.22.3)
- **Method:** a disposable probe harness launched each entry point over stdio
  JSON-RPC from a throwaway RO-Crate whose path contains spaces
  (`RO Crate Fixture 27724/ro-crate-metadata.json`, fixture name
  `ACP Probe Fixture Crate 27724`). Every subprocess was bounded by a hard
  watchdog kill; no global installs were performed and no user configuration
  files were edited. Logged payloads strip `env`/`headers` and
  token/secret-looking keys, so credentials never enter this matrix.
- **Negotiation recipe per provider:** send an ACP v2 `initialize`
  (`protocolVersion: 2` + `capabilities` + `info`); when the peer answers
  `protocolVersion: 1` or rejects v2, open a **fresh connection** and send a
  v1-shaped `initialize` (`protocolVersion: 1` + `clientCapabilities` +
  `clientInfo`). This mirrors the negotiation implemented in checkpoint 1.
- **Scope:** `initialize`, `session/new` (crate cwd with spaces), and
  `session/close` where supported. A successful `initialize` alone does not
  qualify a provider: streaming, cancellation, and RO-Crate MCP tool calls are
  verified by the live acceptance checks in later checkpoints.

## Results

| Provider | Local ACP entry point · version | Negotiated wire | Advertised capabilities (summary) | Auth method | Session setup | Outcome |
| --- | --- | --- | --- | --- | --- | --- |
| Codex | RocKIT-bundled `@agentclientprotocol/codex-acp` 2.12.1 (`node …/codex-acp/dist/index.js`) | **2** (v2 request accepted) | session: prompt{embeddedContext,image}, mcp{stdio,http,acp}, delete, additionalDirectories, fork, options, title, systemPrompt; auth.status; providers | `api-key`, `chat-gpt` (agent flows) | `session/new` OK (id + configOptions + availableCommands); `session/close` OK | **Verified to session setup** |
| Claude Code | `claude-agent-acp` — not installed | — | — | — | — | **Blocked: installation.** No `claude` CLI and no `claude-agent-acp` on PATH (`command -v` empty, no `~/.claude`). |
| OpenCode | `~/.opencode/bin/opencode acp` · v2.4.2 | **1** (v2 request answered `protocolVersion: 1`; fresh v1 init OK) | loadSession; prompt{embeddedContext,image}; mcp{http}; sessionCapabilities{additionalDirectories, close, delete, fork, list, resume} | `opencode-login` (terminal flow) | `session/new` OK in crate dir with spaces; `session/close` OK | **Verified to session setup.** `opencode auth list` shows no authenticated integration, yet a checkpoint 1 live smoke still completed a full v1 turn from the shared client (see below), so a local or anonymous model path exists on this VM. |
| Gemini CLI | `gemini --acp` — not installed | — | — | — | — | **Blocked: installation.** No `gemini` on PATH, no `~/.gemini`. |
| Qwen Code | `qwen --acp` — not installed | — | — | — | — | **Blocked: installation.** No `qwen` on PATH, no `~/.qwen`. |
| DeepSeek Harness | `pnpm dsh --profile acp` from a configured local checkout | — | — | — | — | **Blocked: installation.** `pnpm` is available but no DeepSeek Harness source checkout is configured on this VM (no `~/deepseek*`). |
| ZCode | `zcode-acp-server` — not installed | — | — | — | — | **Blocked: installation.** Not on PATH and not in the npm global root (`~/.local/lib/node_modules` holds only `@openai/codex`). |
| Pi Coding Agent | `pi-acp` — not installed | — | — | — | — | **Blocked: installation.** Not on PATH, no `pi`/`pi-acp` executable or checkout found. |

Failure classes are kept distinct: **installation** (nothing to launch),
**authentication** (entry point works, no usable credentials — OpenCode on
this VM), and **protocol** (negotiation or session failure — none observed).

## Notes per verified provider

### Codex (bundled adapter)

- The workspace dependency was initially missing from `node_modules` (yarn
  integrity mismatch, no `@agentclientprotocol` tree). Restored with
  `yarn install --frozen-lockfile` — no lockfile or dependency change.
- v2 `initialize` accepted directly; `session/new` returned a session plus
  config options (model, mode, …) and slash commands; `session/close`
  succeeded. The adapter reads the user's `~/.codex` skills during startup;
  no credentials appeared in any response.
- The `codex` CLI 0.172.0 at `~/.local/bin/codex` is the **terminal** entry
  point only; embedded chat launches the bundled adapter above.

### OpenCode

- Answered the v2 `initialize` with `protocolVersion: 1` and full v1
  `agentCapabilities`; per the negotiation guide the connection could
  continue, but the fresh-connection v1 `initialize` (v1 request shape with
  `clientInfo`) was used to confirm the v1 handshake path end to end.
- `session/new` succeeded with the crate directory (spaces) as `cwd` and
  `mcpServers: []`, and answered `available_commands_update` notifications.
- Auth state on this VM: `opencode auth list` → “No authenticated
  integrations”. `session/new` still works, so session setup does not require
  auth. A checkpoint 1 live smoke through the extracted shared ACP client
  (`AcpAgentAdapter`) additionally completed a full v1 turn — negotiation
  down to v1, session setup in a spaced crate directory, streamed reply, and
  v1 prompt-response completion — so an unauthenticated local or anonymous
  model path is available in this OpenCode installation.

## Reproducing a probe round

1. Create a disposable crate directory whose path contains spaces and a
   minimal `ro-crate-metadata.json`.
2. Launch the entry point with stdio pipes, send the v2 `initialize` above,
   and record the response (or JSON-RPC error).
3. On `protocolVersion: 1` or a v2 rejection, relaunch and send the v1
   `initialize` shape.
4. Call `session/new` with the crate as `cwd` and `mcpServers: []`, then
   `session/close` when the negotiated version supports it.
5. Kill every subprocess on a hard deadline; redact env/credential fields
   from anything recorded.

The checkpoint 0 harness itself was disposable (kept outside the repository);
the negotiation behavior it verified is encoded in the shared client
(`src/node/acp-agent-adapter.ts`) and covered by mock-peer tests
(`test/test-acp-agent-adapter.js`).
