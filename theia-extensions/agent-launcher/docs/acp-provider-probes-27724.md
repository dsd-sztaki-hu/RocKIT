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

## Checkpoint 4 round · 2026-11-27

- **Date:** 2026-11-27 · **OS:** Linux x64 (`linux 6.x`, Node v24.22.3) ·
  **Scope:** the remaining five providers (Gemini CLI, Qwen Code, DeepSeek
  Harness, ZCode, Pi) plus the Claude cancel blocker from checkpoint 3,
  the enablement policy, and the `startSession` restore-scope fix.
- **Method:** every observed published release was installed into a
  throwaway npm prefix whose path contains spaces (for example
  `/tmp/opencode/acp-cp4/Gemini CLI Install 27724`), pinned to the version
  below, with an isolated npm cache — no global installs, no user
  configuration touched (the one file the ZCode bridge wrote outside its
  isolated dirs, `~/.config/zcode-acp/sandbox.json`, was removed again and
  is recorded as a packaging observation). Each provider's bin directory
  was put on `PATH` and the entry point resolved through the real registry
  detection, then driven through the real shared client
  (`AcpAgentAdapter`) with the real RO-Crate MCP server passed in ACP
  session setup, from the fixture crate
  `ACP Checkpoint 4 Fixture Crate` (spaced path, root dataset name
  `ACP Checkpoint 4 Fixture Crate`). Every process assertion tracked only
  descendants of the launched adapter (pid + `/proc` start time); no
  `pkill`/`killall`; a hard watchdog bounded every run.
- **Model fixture:** where the provider supports configuring a local
  model endpoint, a deterministic scripted fixture
  (`/tmp/opencode/acp-cp4/model-fixture.js`, kept outside the repository)
  stood in as the provider's model API — it speaks the Anthropic Messages
  API (Claude Code, DeepSeek Harness), OpenAI chat completions (Qwen Code,
  Pi), and the Google Generative Language API (Gemini CLI), and answers
  scripted prompts including real tool-call round trips. The provider
  binary, its ACP protocol, streaming, cancellation, permission prompts,
  and the RO-Crate MCP round trip are all real; only the model weights are
  scripted, with a dummy API key. **This is fixture-based verification,
  not real hosted auth/platform verification** — hosted-model behavior
  (quality, quota, OAuth flows) remains unverified for every provider
  below, and would need user-provided credentials to exercise.
- **Harness:** `/tmp/opencode/acp-cp4/live-acp-check-27724-cp4.js`
  (kept outside the repository, like the checkpoint 3 harness), running
  the same seven checks: negotiation + session setup, first turn with
  incremental streaming, cancel mid-turn, another prompt in the same
  chat, a real `read_crate` MCP round trip, and close killing the owned
  process tree. Permission requests that the agents raise for MCP tool
  use are answered explicitly (allow-once) and logged by the harness —
  the interactive chat surfaces them to the user instead.

### Results

| Provider | Release (isolated install) | Wire | Checks | Outcome |
| --- | --- | --- | --- | --- |
| Gemini CLI | `@google/gemini-cli` 0.71.1 | **1** | **7/7** | **Verified.** Enabled. |
| Qwen Code | `@qwen-code/qwen-code` 0.28.7 | **1** | **7/7** | **Verified.** Enabled. |
| Claude Code | `@agentclientprotocol/claude-agent-acp` 0.113.0 | **2** | **7/7** | **Verified** (checkpoint 3 blocker resolved). Enabled. |
| DeepSeek Harness | `@deepseek-ai/dsh` 0.2.2-rc.5 (npm release of the plan's source-evidence tag) | **1** | 5/7 | **Blocked: streaming.** Disabled. |
| ZCode | `zcode-acp-server` 0.96.3 | 1 (initialize) | 0/2 turns | **Blocked: platform.** Disabled. |
| Pi | `pi-acp` 0.0.35 + `@earendil-works/pi-coding-agent` 1.7.0 | **1** | 6/7 | **Blocked: MCP wiring.** Disabled. |

### Gemini CLI (`@google/gemini-cli` 0.71.1) — 7/7

| Check | Result |
| --- | --- |
| Negotiation + session setup | **v1** (v2 request answered `protocolVersion: 1`; fresh v1 connection used); `session/new` OK in the spaced crate directory |
| First turn (numbers 1–20) | completed; reply correct |
| Incremental streaming | 20 text growth events while running |
| Cancel mid-turn | streaming observed, `session/cancel` acknowledged, status ready after |
| Same chat accepts another prompt | completed ("again") |
| RO-Crate MCP tool call | real `read_crate` activity through session setup; reply contains the fixture root title; the agent asks `session/request_permission` for the MCP server tool (answered allow-once by the harness) |
| Close kills the owned process tree | the entry point and the RO-Crate MCP server node process exited |

- **Launch requirement found:** Gemini CLI enables folder trust by default,
  and an untrusted crate folder makes it silently skip the stdio MCP
  servers passed in ACP session setup — the first probe round failed the
  MCP check exactly this way (no rocrate tools in the model request, no
  error). Checkpoint 4 answered this by setting
  `GEMINI_CLI_TRUST_WORKSPACE=true` in the registry launch; the supervisor
  review reversed that (the variable bypasses the user's explicit trust
  decision and loads crate-local hooks, settings, commands, and extra MCP
  servers before consent) — see "Supervisor review fixes" below for the
  replacement mechanism and the re-run evidence.
- **Auth:** `GEMINI_API_KEY`/OAuth per its own flow; the probe used
  `GEMINI_API_KEY` (dummy) plus `GOOGLE_GEMINI_BASE_URL` pointed at the
  fixture, which the CLI accepts for `gemini-api-key` auth.

### Qwen Code (`@qwen-code/qwen-code` 0.28.7) — 7/7

| Check | Result |
| --- | --- |
| Negotiation + session setup | **v1**; `session/new` OK in the spaced crate directory |
| First turn (numbers 1–20) | completed; reply correct |
| Incremental streaming | 21 text growth events while running |
| Cancel mid-turn | streaming observed, `session/cancel` acknowledged, status ready after |
| Same chat accepts another prompt | completed (the recorded reply text can reflect Qwen's background memory/suggestion model calls, which the fixture also answers; the turn itself completes) |
| RO-Crate MCP tool call | real `mcp__rocrate__read_crate` activity; reply contains the fixture root title; the agent asks `session/request_permission` (proceed_once) for the MCP tool |
| Close kills the owned process tree | the entry point, its `--expose-gc` worker, the RO-Crate MCP server, **and a `systemd-inhibit` helper Qwen spawns** all exited |

- **Deferred tools:** Qwen's non-interactive/ACP mode exposes MCP tools
  through its `tool_search` meta-tool rather than listing them eagerly;
  the round trip works (search → load → call). Folder trust is **off** by
  default in Qwen Code, so no launch env is needed.
- **Auth:** `/auth` (Qwen account or API-key provider) or environment
  variables alone (`OPENAI_API_KEY` selects OpenAI-compatible auth; the
  probe used `OPENAI_BASE_URL`/`OPENAI_MODEL`/`OPENAI_API_KEY` against
  the fixture).
- **Probe artifact, not a defect:** Qwen persists auto-memory under its
  home directory, so repeated probe runs with the same isolated home see
  earlier runs' prompts in memory-model calls.

### Claude Code (`@agentclientprotocol/claude-agent-acp` 0.113.0) — 7/7, checkpoint 3 blocker resolved

| Check | Result |
| --- | --- |
| Negotiation + session setup | **v2** (capabilities incl. `session.prompt{embeddedContext,image}`, `mcp{stdio,http}`) |
| First turn (numbers 1–20) | completed; reply correct |
| Incremental streaming | 20 text growth events while running |
| Cancel mid-turn | **streaming observed, `session/cancel` acknowledged, status ready after** — the checkpoint 3 blocker is gone in the current release (the fix landed in 0.100.0, "align session/cancel … with the ACP v2 spec") |
| Same chat accepts another prompt | completed ("again") |
| RO-Crate MCP tool call | real `mcp__rocrate__read_crate` activity via Claude Code's `ToolSearch` deferred-tool flow; reply contains the fixture root title; the agent asks `session/request_permission` (Yes/No) for the tool |
| Close kills the owned process tree | the SDK-spawned `claude` CLI child and the RO-Crate MCP server exited |

- **Scope move:** the current published release lives in the
  `@agentclientprotocol` scope; the unscoped `claude-agent-acp` npm
  package is frozen at 0.100.3 (the version with the cancel limitation).
  The registry's install hint now names
  `npm install -g @agentclientprotocol/claude-agent-acp`.
- **Permission mode:** the adapter starts sessions in Claude Code's
  **Auto** mode, whose model-based safety check decides tool approvals
  itself — that contradicts RocKIT's approval policy (and in the probe it
  refused to run the MCP tool outright: "Auto mode is unavailable: its
  safety check does not run for this session"). The shared client now
  switches any session that starts in an auto-approving permission mode
  (auto/bypass/yolo) to its manual choice right after setup, generically
  (v2 `session/set_config_option` with the `type: "id"` discriminator,
  v1 `session/set_mode`); covered by mock-agent tests. Claude then asks
  real Yes/No permission requests for MCP tools, which the chat surfaces.
  (The supervisor review later closed this switch's fail-open: a mode that
  cannot be transitioned now fails setup — resumed sessions included —
  instead of receiving prompts; see "Supervisor review fixes" below.)
- **Auth:** `ANTHROPIC_API_KEY` (dummy) plus `ANTHROPIC_BASE_URL` at the
  fixture and an isolated `CLAUDE_CONFIG_DIR`; real hosted auth remains
  user-provided.

### DeepSeek Harness (`@deepseek-ai/dsh` 0.2.2-rc.5) — 5/7, blocked on streaming

Probed against the published npm release of the same version as the plan's
source-evidence tag `dsh-v0.2.2-rc.5` (the npm package bundles the same
`dsh-acp` server the source checkout launches via `pnpm dsh --profile
acp`).

| Check | Result |
| --- | --- |
| Negotiation + session setup | **v1** (`session/list`/`resume`/`close` advertised; stdio MCP accepted); `session/new` OK in the spaced crate directory, run with the process cwd distinct from the crate cwd |
| First turn (numbers 1–20) | completed; reply correct |
| Incremental streaming | **FAIL by design: 1 text growth event** — the ACP server reports whole committed messages ("committed assistant messages and thoughts … raw provider deltas stay off the wire", per its README), so there is no incremental `agent_message_chunk` stream to observe |
| Cancel mid-turn | the turn was genuinely running (the model stream paces ~60 s) and `session/cancel` ended it within the 5 s acknowledgement bound, status ready after; the check still records FAIL because no streaming could be observed first — same committed-messages limitation |
| Same chat accepts another prompt | completed ("again") |
| RO-Crate MCP tool call | real `read_crate` activity through session setup; reply contains the fixture root title (the provider calls the model non-streaming for tool turns — the fixture answers those with a JSON body) |
| Close kills the owned process tree | the entry point and the RO-Crate MCP server exited |

- **Blocker (acceptance):** the plan's live check 2 requires observing
  incremental text; dsh's automation-only ACP surface cannot provide it
  in 0.2.2-rc.5. Everything else — including cancellation of a genuinely
  running turn and the full MCP round trip — passes. DeepSeek stays
  disabled until upstream streams incrementally or the acceptance rule is
  renegotiated.
- **Blocker (this VM, source recipe):** the registry launches DeepSeek
  from a configured source checkout. A shallow clone of the tag (244 MB)
  resolves and its `pnpm dsh` script, workspace layout, and engines check
  out (Node v24.22.3 ≥ 24.9), but the monorepo install (1755 lockfile
  packages plus `pnpm run build`) does not fit this VM's disk (~3 GB free
  on tmpfs-backed `/tmp`, ~2.5 GB on `/`), so checkout dependency
  readiness is recorded unverified, not failed. The npm-release probe
  above covers the same server version's protocol behavior.
- **Auth:** `DEEPSEEK_API_KEY` (dummy) plus `DEEPSEEK_BASE_URL` at the
  fixture (the provider appends `/v1/messages`); real hosted auth remains
  user-provided.

### ZCode (`zcode-acp-server` 0.96.3) — blocked on platform

The npm bridge installs and negotiates: `initialize` answers **ACP v1**
with capabilities, and `session/new` is accepted lazily. Every turn then
dies because the bridge cannot spawn its backend:

```
[zcode-acp] backend: reader exited (spawn failed: zcode not found —
  install the zcode CLI, put it on PATH, or set ZCODE_BIN)
```

- **Blocker:** the bridge requires the proprietary ZCode CLI (`zcode
  app-server --stdio`), which only ships inside the Zhipu ZCode desktop
  app (bundle path, `ZCODE_BIN`, or PATH) plus GLM credentials
  (`~/.zcode/v2/config.json` written by the app). Neither is installable
  from npm, and no local model endpoint can be configured into the
  backend, so no fixture-based verification is possible. Only
  user-provided ZCode desktop installations could get farther.
- **Policy blocker:** the bridge's default new-session mode is `yolo`
  (unrestricted auto-approval). Even with a real backend, enabling would
  require launching it in a guarded/manual mode and verifying that
  against a real installation.
- **Packaging observation:** on first run the bridge writes a
  machine-global `~/.config/zcode-acp/sandbox.json` (Seatbelt template)
  outside any XDG isolation — removed after the probe; worth reviewing if
  ZCode is ever enabled.

### Pi (`pi-acp` 0.0.35 + Pi 1.7.0) — 6/7, blocked on MCP wiring

| Check | Result |
| --- | --- |
| Negotiation + session setup | **v1**; `session/new` OK in the spaced crate directory |
| First turn (numbers 1–20) | completed; reply correct |
| Incremental streaming | 20 text growth events while running |
| Cancel mid-turn | streaming observed, `session/cancel` acknowledged, status ready after |
| Same chat accepts another prompt | completed ("again") |
| RO-Crate MCP tool call | **FAIL: no `read_crate` activity, no title** — the model requests carry only Pi's built-in tools (`read`, `bash`, `edit`, `write`); the rocrate server passed in session setup never reaches the model |
| Close kills the owned process tree | the entry point and its `pi` child exited |

- **Blocker:** pi-acp 0.0.35 accepts the ACP `mcpServers` and stores them
  in session state but does not wire them to the Pi agent — its README
  documents the same limitation ("MCP servers are accepted in ACP params
  and stored in session state, but not wired through to pi in this
  adapter"), and the probe reproduces it on the wire. The RO-Crate MCP
  acceptance check cannot pass; Pi stays disabled until the adapter wires
  MCP through (its README points at the separate `pi-mcp-adapter`).
- **Auth:** Pi model providers are configured in the agent directory
  (`~/.pi/agent/models.json`, relocated with `PI_CODING_AGENT_DIR`); the
  probe used an OpenAI-compatible fixture provider with `defaultModel`
  set. Real provider credentials remain user-provided.
- **Launch requirement found:** `pi-acp` only bridges `pi --mode rpc`, so
  the Pi coding agent must be installed next to the adapter; the registry
  now requires the `pi` companion executable and names it in the hint
  when missing.

### Enablement policy (checkpoint 4)

A provider's embedded chat is enabled only when its ACP entry point is
detected **and** its live acceptance checks have passed against an
observed published release (`acceptanceReady` in the registry; Codex and
OpenCode carry their checkpoint 3 verification). A detected-but-blocked
provider is reported unavailable with its named blocker, and the backend
refuses to start it with the same message — the UI gate and the launch
path enforce one rule. Gemini and Qwen are enabled; Claude is enabled
with the checkpoint 4 verification; DeepSeek, ZCode, and Pi stay disabled
with the blockers above. Covered by registry and service tests.

### `startSession` restore scope (checkpoint 4)

Resuming a stored chat is now scoped to its provider and crate: a resume
request whose provider or cwd differs from the stored session is rejected
with an actionable error instead of silently loading one provider's
transcript through another provider's launch. Matching resumes (including
legacy Codex and SDK-era Claude history) are unchanged. Covered by
service tests.

## Supervisor review fixes · 2026-11-27

- **Date:** 2026-11-27 · **OS:** Linux x64 (`linux 6.x`, Node v24.22.3) ·
  **Scope:** the two focused fixes from the checkpoint 4 supervisor review —
  removing the automatic Gemini workspace-trust bypass, and closing the
  fail-open manual-approval mode handling (new sessions, resumed sessions,
  and the bundled Codex policy).
- **Method:** same ground rules as checkpoint 4 — isolated throwaway npm
  installs (`@google/gemini-cli` 0.71.1,
  `@agentclientprotocol/claude-agent-acp` 0.113.0), the scripted model
  fixture, the real registry detection, the real shared client
  (`AcpAgentAdapter`), and the real RO-Crate MCP server through ACP session
  setup, from disposable crate directories with spaces. No global installs,
  no user configuration touched (the one `trustedFolders.json` written for
  the trusted-crate run lived in a disposable isolated `HOME`), and
  `GEMINI_CLI_TRUST_WORKSPACE` was never set by the probes.

### Fix 1: Gemini workspace trust is the user's decision

The registry no longer injects `GEMINI_CLI_TRUST_WORKSPACE=true` into the
Gemini launch. Per Gemini CLI's own trusted-folders documentation, that
variable bypasses the explicit trust dialog and its restricted safe mode,
loading crate-local hooks, settings, commands, and extra MCP servers before
the user consented. The launch now leaves the inherited environment exactly
as the user supplied it, and Gemini's own trusted-folders mechanism
(`~/.gemini/trustedFolders.json`, written by the interactive trust dialog)
governs. When the agent's output reports an untrusted folder — Gemini CLI
0.71.1 logs "Skipping project agents due to untrusted folder" and "Project
hooks disabled because the folder is not trusted" while it silently skips
the ACP-passed MCP servers — the chat surfaces the registry's setup hint
(run `gemini` in the crate directory once and choose "Trust folder", or set
`GEMINI_CLI_TRUST_WORKSPACE=true` in the environment RocKIT inherits). The
hint also rides fatal startup failures whose output matches a trust
refusal, and the provider's availability detail carries it as a setup note.
RocKIT never writes Gemini's trust store and never sets the variable
itself.

Live evidence (real adapter, real Gemini CLI 0.71.1, real RO-Crate MCP
server, scripted model):

| Run | Trust state | Result |
| --- | --- | --- |
| Untrusted crate, no env var | no rule anywhere | Turn completes; the MCP round trip **fails exactly as Gemini itself decides** (no `read_crate` activity, no title — the servers are skipped, **no default trust bypass**); the actionable trust hint surfaces in the chat from the agent's own untrusted-folder output |
| Trusted crate | `trustedFolders.json` entry written the way the interactive dialog writes it | First turn, streaming, a real `session/request_permission` (proceed_once) for the MCP tool, and the real `read_crate` round trip returning the fixture root title all pass |

So Gemini keeps working for already trusted crates through Gemini's own
mechanism, and untrusted crates stay untrusted until the user decides.
Covered by registry tests (no env injection, hint present, no hint for
providers without a trust mechanism) and mock-agent tests (the hint
surfaces from trust-refusing output, decorates fatal exits, and stays
silent for launches without a hint).

### Fix 2: manual approval is enforced, not hoped for

`applyManualApprovalMode` no longer fails open. A session that reports an
auto-approving permission mode (auto/bypass/yolo) must reach its manual
choice before RocKIT sends any prompt: no manual choice offered, a rejected
switch, or a v2 switch response still reporting an auto-approving current
mode all fail session setup with an actionable error, and the failed setup
releases the connection so no prompt is ever sent. The rule now also runs
on **resume**: the `session/resume` response is checked through the same
path (v2 `configOptions`, v1 `modes` — including the v1-spec
`currentModeId` field, which the previous code missed), so a stored session
that returns to an auto-approving mode is switched or refused instead of
silently trusted. The bundled Codex adapter keeps its historical behavior
through an explicit `manualApprovalPolicy: 'best-effort'` on its launch
config — its `agent-full-access` start mode is RocKIT's own choice — rather
than the accident of the auto-approving-value detection not matching that
string; every externally detected provider keeps the fail-closed default.
Agents that advertise no permission-mode state keep their ordinary
defaults under both policies.

Live evidence against real `claude-agent-acp` 0.113.0 (scripted Anthropic
model fixture; Claude starts sessions in its auto-approving "auto" mode):

| Run | Result |
| --- | --- |
| New session | mode `auto` detected and switched to the manual `default` (with the switch response verified); turn completed |
| Reopen a switched session (resume) | resume response's mode state re-checked; the persisted manual mode completes another turn, zero errors |
| Reopen a session deliberately left in `auto` (raw client reverted it, as a user or the agent's own mode picker could) | the resume check engages, switches the mode back to `default` **before** the prompt, and the turn completes |

Mock-agent tests cover the failure matrix end to end: rejected switch, no
manual choice offered, ineffective switch (response still auto), resumed
auto mode with a rejected switch (all fail setup with zero `session/prompt`
requests), the best-effort Codex policy recording instead of failing, and
the v1 resume path reporting `yolo` through the spec field.
