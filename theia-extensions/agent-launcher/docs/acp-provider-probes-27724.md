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

## Checkpoint 3 round · 2026-11-27

- **Date:** 2026-11-27 · **OS:** Linux x64 (`linux 6.x`, Node v24.22.3) ·
  **Scope:** live acceptance for the migrated Claude path and the OpenCode v1
  path through the shared client (with the bundled Codex path re-checked
  against the new teardown), plus the bounded process-tree cleanup.
- **Method:** a disposable harness (kept outside the repository, in
  `/tmp/opencode`) drove the real `AcpAgentAdapter` from the compiled
  extension against the locally detected entry points, with the real
  RO-Crate MCP server passed through ACP session setup (stdio local mode
  replaces the app's `--connect` socket only because no dashboard runs in a
  headless probe; the ACP-side session setup is identical). The fixture crate
  path contains spaces (`ACP Checkpoint 3 Fixture Crate`), its root dataset
  name is `ACP Checkpoint 3 Fixture Crate`, and every process assertion
  tracked only descendants of the launched adapter, identified by pid plus
  `/proc` start time so a reused pid can never count. No `pkill`/`killall`,
  no global installs, no user configuration changes; a hard watchdog bounded
  every run.

### Codex (bundled `@agentclientprotocol/codex-acp` 2.12.1, ChatGPT login)

Ran once through the same harness using the real `codexAcpLaunchConfig()`,
`7/7` checks: **v2** negotiation, completed turns with 39 streaming growth
events, `session/cancel` acknowledged mid-turn, another prompt in the same
chat, a real `read_crate` MCP call returning the fixture title, and close
killing all three descendants (two `@openai/codex-linux-x64` core processes
and the RO-Crate MCP server node process).

### OpenCode (installed `~/.opencode/bin/opencode acp`, v2.4.2)

Ran twice, `7/7` checks both times:

| Check | Result |
| --- | --- |
| Negotiation + session setup | **v1** (v2 request answered `protocolVersion: 1`; fresh v1 connection used) |
| First turn (numbers 1–20) | completed; reply correct |
| Incremental streaming | 2+ text growth events while running |
| Cancel mid-turn (numbers 1–500 in words) | streaming observed, `session/cancel` acknowledged, status ready after |
| Same chat accepts another prompt | completed |
| RO-Crate MCP tool call | real `read_crate` activity through session setup; reply contains the fixture root title |
| Close kills the owned process tree | entry point, the private `opencode serve --stdio --port 0`, and the MCP server node process all exited |

Auth state during the round: `opencode auth list` → “No authenticated
integrations”; the anonymous/local model path of this installation still
completed every turn. The descendant cleanup result is the fix for the
orphaned private `opencode serve` processes observed in the earlier
checkpoint 3 work: OpenCode starts that server detached in its own process
group, so the previous group-only signal could not reach it. The transport
now enumerates descendants from `/proc` parent chains and signals them
individually, with an identity-verified follow-up kill (see
`src/node/json-rpc-child-process.ts`); the behavior is covered by the
`daemonize` mock-agent tests in `test/test-acp-lifecycle.js`.

### Claude Code (isolated probe install `claude-agent-acp` 0.100.3)

`claude-agent-acp` is not installed on this VM, so the probe installed it
into a throwaway npm prefix (no global install, isolated cache) and ran it
with an empty throwaway `HOME`/`CLAUDE_CONFIG_DIR` and no credentials:

- **Wire version 2** accepted directly (capabilities include
  `session.prompt{image,embeddedContext}`, `mcp{stdio,http}`,
  `systemPrompt{mode{override}}`, `additionalDirectories`, `delete`,
  `fork`, plus an auth-status capability); no v1 fallback needed.
- `session/new` succeeded in the spaced crate directory and returned
  permission modes with **`default` = “Manual — always ask before making
  changes”**, matching RocKIT's non-automatic permission flow.
- Through the shared client, the unauthenticated turn ended with the
  decorated error `Authentication required` + the `claude login`
  instructions from the provider registry; the SDK-spawned `claude` CLI
  child and the MCP server process were both killed on close.
- **Blocker for real model acceptance:** no Claude credentials on this VM
  and secrets are out of scope, so streaming, cancel-during-turn, and the
  MCP tool call could not be exercised against a live model. The wire path,
  session setup, auth error surfacing, and cleanup are verified above.
- Adapter limitation observed while probing: `session/cancel` answers
  `-32601 Method not found` in claude-agent-acp 0.100.3, so RocKIT's Stop
  button cannot end a running Claude turn through this adapter version; the
  bounded cancel wait keeps the chat honest and the limitation is recorded
  for the checkpoint 4 review.

### Process cleanup model and limits (checkpoint 3)

Normal chat close SIGTERMs the process group plus every `/proc`-enumerated
descendant, then after 2s re-signals the tree while the root lives and kills
captured descendants whose start time still matches (a reused pid is never
signaled). Backend shutdown uses a synchronous SIGKILL of the enumerated
tree. Limits, by design:

- Linux: full descendant enumeration via `/proc`.
- macOS: no `/proc`; only the process group is signaled, so a daemonized
  helper whose parent already exited cannot be reached.
- Windows: `taskkill /T` walks parentage; a detached process whose parent
  already exited is not reachable.
- A descendant spawned after the SIGTERM snapshot, or one that traps SIGTERM
  after its parent exited, can survive a graceful close (the synchronous
  shutdown kill is the harder bound).
- A force-quit (SIGKILL) of the RocKIT backend itself runs no user-space
  cleanup, so owned agent processes outlive it, like any child process.

### Prior checkpoint 3 evidence

The earlier (interrupted) checkpoint 3 run reported 9/9 live checks with
real OpenCode but left orphaned private `opencode serve` processes. That
harness is gone, so its exact 9-check list cannot be re-run as stated; the
substance is re-verified above with a repeatable 7-check harness whose
cleanup check now asserts the previously orphaned server exits. The orphan
condition itself was reproduced and fixed (see the OpenCode table).
