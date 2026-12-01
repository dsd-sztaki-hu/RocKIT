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
- **Adapter cancellation, corrected:** the original probe observed
  `-32601 Method not found` for `session/cancel` in claude-agent-acp 0.100.3
  and read it as a Stop blocker. That observation was wrong: the -32601
  answered a **request-style** cancellation (an id-carrying `session/cancel`
  request), which the ACP spec and RocKIT's client do not use — Stop sends
  the `session/cancel` **notification**. The supervisor's rerun of the real
  unscoped 0.100.3 through the same fixture/MCP harness passed **7/7
  including Stop** (see "Supervisor review round 2"); the original
  observation is recorded here together with why it was misread.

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
- A descendant that daemonized out of the process group is captured by
  identity while the root is alive: before a protocol close (the
  `session/close` handshake) and by a periodic descendant watch (every
  500 ms while the root lives), so a helper spawned during a turn whose
  root then crashes unannounced is still killed at the crash handling,
  close, or shutdown — by `/proc` start-time identity, never by a
  recycled pid, and never a pid that was not enumerated as the root's
  descendant. Remaining limit, stated exactly: a descendant that first
  appears in the window between the last watch tick before an unannounced
  root crash and the crash itself, observed by no later tick, cannot be
  reached afterwards — the crash reparents it (no `/proc` walk can find
  it), its pid was never identity-captured, and no other scan could
  distinguish it from unrelated processes without risking them.
- Retained identities of dead helpers are pruned (immediately when the
  death is already observable, and once more ~2s after the root's exit or
  a dead-root dispose), so repeated self-exiting closes do not grow the
  retained registry; a live helper keeps its identity until a kill
  verifies it gone.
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

(The table records this round's state. The later "Provider round 2"
section reclassifies ZCode's blocker from platform to authentication
after the desktop-app research, and enables Pi through the explicitly
configured MCP-forwarding adapter opt-in — stock pi-acp stays disabled.)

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
| Cancel mid-turn | **streaming observed, `session/cancel` acknowledged, status ready after** — Stop works through the protocol notification (the checkpoint 3 "-32601 blocker" was later shown to be an artifact of request-style cancellation, not a user-facing Stop failure; see "Supervisor review round 2") |
| Same chat accepts another prompt | completed ("again") |
| RO-Crate MCP tool call | real `mcp__rocrate__read_crate` activity via Claude Code's `ToolSearch` deferred-tool flow; reply contains the fixture root title; the agent asks `session/request_permission` (Yes/No) for the tool |
| Close kills the owned process tree | the SDK-spawned `claude` CLI child and the RO-Crate MCP server exited |

- **Scope move:** the current published release lives in the
  `@agentclientprotocol` scope; the unscoped `claude-agent-acp` npm
  package is frozen at 0.100.3. That old release still handles Stop
  correctly through the `session/cancel` notification (see "Supervisor
  review round 2"), so this is a maintenance recommendation, not a
  compatibility gate. The registry's install hint now names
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

## Provider round 2 · 2026-11-27 (Pi opt-in, ZCode reclassification, DeepSeek upstream link)

- **Date:** 2026-11-27 · **OS:** Linux x64 (`linux 6.x`, Node v24.22.3) ·
  **Scope:** the three checkpoint 4 blockers that follow-up research could
  move: Pi (an MCP-forwarding adapter build), ZCode (the desktop-app
  research), and DeepSeek (the upstream streaming discussion).
- **Method (Pi):** the pinned source revision
  `toonvd/pi-acp@da62bb74d506c601dcbd99768c3d5a28b848c5ba` — an
  independently maintained port of upstream
  [pi-acp PR #164](https://github.com/svkozak/pi-acp/pull/164) ("Mount
  session/new MCP array on the pi process") plus its review follow-ups —
  was cloned into `/tmp/opencode/pi-acp-27724/repo` (blob-filtered,
  detached checkout at the exact commit) and **reviewed before running**:
  `src/acp/mcp-handoff.ts`, `src/acp/pi-mcp-bridge.ts`, the handoff paths
  of `src/acp/agent.ts` / `src/acp/session.ts` / `src/pi-rpc/process.ts`,
  `tsup.config.ts`, and `package.json` (no install-time lifecycle scripts;
  dependencies are `@agentclientprotocol/sdk`, `cross-spawn`, `zod`).
  Built with `npm install --ignore-scripts` (isolated cache) + `npx tsup`
  — no unreviewed repo script ran; the repo's own handoff/restore unit
  tests passed (15/15) before any live run. The live probe reused the
  checkpoint 4 fixtures unchanged: stock `@earendil-works/pi-coding-agent`
  1.7.0 from the isolated npm install, the same agent dir
  (`PI_CODING_AGENT_DIR`, fixture provider + `defaultModel`), the same
  scripted model fixture, the same RO-Crate MCP server, and the same
  spaced-path crate (`ACP Checkpoint 4 Fixture Crate`). No global installs,
  no user configuration touched; every run bounded by the harness watchdog.
  Harness: `/tmp/opencode/pi-acp-27724/live-acp-check-27724-pi-mcp.js`
  (checkpoint 4 harness + a `pi-mcp`/`pi-configured` entry; kept outside
  the repository).

### What the pinned build changes (source review)

Upstream PR #164 mounts the ACP `session/new` `mcpServers` on the pi
process with **zero pi core changes**: pi-acp spawns `pi --extension
<bridge>` with the server list in a handoff, and the bundled bridge
registers each server through `pi.registerMcpServer` during extension
load, so pi's own MCP extension connects them on `session_start`. The
pinned revision hardens the PR:

- the handoff travels in a **0600 temp file**
  (`PI_ACP_MCP_SERVERS_FILE`) that the bridge reads and unlinks, not the
  child env block — no secret leak to the process tree, no env-size
  limits (server configs can carry credentials);
- `toPiMcpHandoff` **validates up front** (non-empty names, pi's
  `A-Za-z0-9_-` name rule, duplicates, `-`/`_` namespace collisions,
  non-empty commands, http(s) URLs, a 64 KiB cap) and **refuses the
  session** for SSE/ACP-transport elements instead of mounting nothing —
  pi swallows extension-load errors, so one bad element would otherwise
  silently drop *all* servers;
- the bridge registers servers with `exposure: 'direct'` so the model
  actually sees their tools (pi's default exposure hides them behind
  codemode);
- the SessionManager remembers each session's servers **in memory only**
  (never persisted: they can hold credentials) and re-mounts them on
  respawn; `session/delete` forgets them;
- the adapter now advertises **`mcpCapabilities.http: true`** (HTTP
  mounting was implemented but unclaimed in the PR).

### The honest runtime distinguishing capability

Both the pinned build and the stock npm release were probed with a bare
v1 `initialize` (same environment, credentials stripped):

| Build | `agentInfo` | `mcpCapabilities` |
| --- | --- | --- |
| pinned #164 port (`da62bb7`) | `pi-acp` 0.0.34 (fork base) | **`{ http: true, sse: false }`** |
| stock npm `pi-acp` 0.0.35 | `pi-acp` 0.0.35 | `{ http: false, sse: false }` |

Both accept the ACP `mcpServers` in `session/new` without an error, so
session setup alone cannot distinguish them — the stock adapter stores
the servers and never wires them (its README documents this). The
advertised `mcpCapabilities.http` flag is the agent's own wire statement
that correlates with actual mounting in these builds: the port advertises
it *because* it mounts both stdio and HTTP servers; the stock adapter
advertises `http: false`. RocKIT's backend requires this advertisement
before any prompt, so the check fails closed against the stock adapter
even when a user explicitly configures it.

### Pi live results — 7/7, enabled through the configured opt-in

Three runs through the real shared client (`AcpAgentAdapter`) with the
real RO-Crate MCP server in ACP session setup: two with an explicit
launch of the pinned build, one resolved end-to-end through the real
registry detection (`ROCKIT_ACP_PI_ADAPTER` + `pi` companion + the
acceptance rule). All three: **7/7**.

| Check | Result |
| --- | --- |
| Negotiation + session setup | **v1**; `session/new` OK in the spaced crate directory; registry run resolved the configured launch with no acceptance blocker |
| First turn (numbers 1–20) | completed; reply correct |
| Incremental streaming | 20 text growth events while running |
| Cancel mid-turn | streaming observed, `session/cancel` acknowledged, status ready after |
| Same chat accepts another prompt | completed ("again") |
| RO-Crate MCP tool call | **real `read_crate` activity; reply contains the fixture root title** — the model requests now carry `mcp__rocrate__*` tools next to pi's built-ins (the fixture log records them), where the stock adapter's requests carried only `read`/`bash`/`edit`/`write` |
| Close kills the owned process tree | the entry point, its `pi` child, and the RO-Crate MCP server exited |

Fail-closed verification (live): pointing `ROCKIT_ACP_PI_ADAPTER` at the
**stock** npm `pi-acp` 0.0.35 never reaches a chat. Detection genuinely
gates the build: the availability scan (`listAcpProviders` /
`refreshAcpProviders`) runs a bounded negotiated `initialize` probe against
the exact configured command — no model calls, no prompt, no session
creation, no writes; the process runs in a temp directory and is
hard-killed once the negotiation answers — reads the peer's own wire
advertisement, and reports Pi **unavailable** with the actionable blocker.
The launch path re-runs the same probe as a safe recheck of the exact
proven command, and the in-connection capability guard
(`assertRequiredSessionMcpSupport`, the fallback diagnostic) still refuses
before `session/new` with the same error
(`does not advertise MCP server support on the negotiated ACP wire …`),
so the RO-Crate MCP servers can never silently disappear again.

### Pi implementation (this round)

- **Registry:** Pi gains `resolveConfigured` — `ROCKIT_ACP_PI_ADAPTER`
  must name an absolute, existing, executable adapter entry point, and
  the `pi` runtime companion must resolve exactly as for a PATH-detected
  install (a configured adapter without `pi` is reported the same way:
  runtime missing). The configured launch carries
  `requireSessionMcpServers: true`. PATH-detected stock `pi-acp` is
  unchanged and **stays disabled** with its blocker, which now names the
  opt-in.
- **Acceptance rule:** `getAcpAcceptanceBlocker` takes the resolved
  launch; a descriptor may accept its explicitly configured entry point
  (`configuredLaunchAccepted`) while the stock installation stays
  blocked. Only Pi sets it. The availability scan and the backend launch
  path share the rule as before.
- **Shared client:** `AcpAgentLaunchConfig.requireSessionMcpServers` —
  when set, the negotiated peer must advertise MCP server support on the
  wire (v1: `mcpCapabilities.http === true`; v2: `session.mcp` with
  stdio or http) or session setup fails before any prompt. The check is
  armed only on the configured Pi launch.
- **Tests:** registry (configured resolution + companion + relative and
  missing paths ignored + stock stays blocked), adapter (a `http:false`
  v1 peer is refused with zero `session/new`/`session/prompt`, a
  `http:true` v1 peer completes the turn, a v2 peer without `session.mcp`
  is refused), service (the configured adapter launches with the check
  armed; the stock PATH install keeps failing with the blocker). Full
  suite: 91/91.

**Honest limits.** The model is the scripted fixture, not a hosted
provider (real credentials remain user-provided). PR #164 is **open and
unmerged** upstream as of 2026-11-27; the probed revision is the pinned
commit of an independently maintained port, and the acceptance evidence
is tied to exactly that revision (`da62bb7`) plus stock pi 1.7.0. The
opt-in trusts the user's exact installed path, but the wire check fails
closed against any build that does not advertise MCP forwarding —
including the stock release and any future build that stops forwarding.
No custom RocKIT Pi protocol was implemented and no configuration is
injected or written into the agent's directories.

**Runnable setup** (what the verified path needs on a user machine):

```sh
# 1. Install the Pi coding agent (stock release).
npm install -g @earendil-works/pi-coding-agent

# 2. Install an MCP-forwarding pi-acp build and note its bin path, e.g.
#    from the verified pinned revision:
#      git clone https://github.com/toonvd/pi-acp && cd pi-acp
#      git checkout da62bb74d506c601dcbd99768c3d5a28b848c5ba
#      npm install --ignore-scripts && npx tsup
#    -> the entry point is ./dist/index.js (executable, shebang `node`)
#    (an npm-installed fork provides the same through its `pi-acp` bin)

# 3. Point RocKIT at the exact adapter entry point (backend environment):
export ROCKIT_ACP_PI_ADAPTER=/absolute/path/to/pi-acp/dist/index.js

# 4. Configure a Pi model provider with real credentials
#    (~/.pi/agent/models.json, or PI_CODING_AGENT_DIR for a custom dir).
```

The stock `npm install -g pi-acp` **without** step 3 keeps Pi disabled
with the MCP-wiring blocker. With step 3 pointed at the stock install, the
detection probe reports the build unavailable and the launch re-check
refuses it (verified above); the connect-time capability guard is the
in-session fallback diagnostic.

### ZCode — platform blocker reclassified to authentication

Checkpoint 4 called ZCode "blocked on platform" because the bridge could
not find the proprietary CLI on this VM. Follow-up research on the
official **ZCode 4.0.0 Linux desktop `.deb`** (unpacked without
installing, then removed again for disk) corrects that: Linux is a
supported platform.

- The `.deb` ships the headless CLI 0.18.0 at
  `opt/ZCode/resources/glm/zcode.cjs` — exactly what the bridge needs
  (`ZCODE_BIN`). With it, bridge 0.96.3 negotiates **ACP v1** and session
  setup is accepted, with the ACP MCP server carried into the backend's
  `session/create` (the bridge merges client servers with the user's
  configured set; probe artifacts:
  `/tmp/opencode/acp-cp4/zcode-backend-catalog-probe.js`).
- **Blocker (authentication):** every turn needs the desktop app's
  **hosted GLM credentials**, and no local model can be substituted — a
  custom fixture provider pushed through
  `provider/updateAccountConfig` + `provider/refreshRegistry` was **not
  ingested** by the app-server's personal provider registry (the model
  fixture received no requests; artifacts:
  `zcode-create-fixture-provider.mjs`, `zcode-fixture-requests.jsonl`).
  Fixture-based verification is therefore impossible; only
  user-provided ZCode desktop credentials could complete the acceptance
  checks.
- **Approval mode:** the bridge's default new-session mode is the
  unrestricted `yolo` (`ZCODE_ACP_MODE` or the user config's
  `session.mode` override it; the mode vocabulary is
  plan/build/edit/guarded/yolo, with `guarded` being yolo semantics plus
  a one-time approval on AST-recognized dangerous shell commands).
  **No launch environment was added** — real approval behavior is
  unverifiable without credentials, and RocKIT does not enable or trust
  broad yolo/guarded modes. What is verified from bridge source review:
  none of the advertised modes is a manual permission choice, so
  RocKIT's existing fail-closed manual-approval enforcement would refuse
  a yolo session (no manual choice offered) rather than send prompts —
  the check stays as is. (Superseded by the "ZCode mode vocabulary and
  stale-record gating round" below: `build` is a verified manual choice —
  the CLI's own permission checker asks before consequential tools in
  build, while guarded/edit run the yolo path — so such sessions are now
  switched to build instead of refused.)
- The registry's ZCode blocker and install hint now state the
  authentication limit and the Linux `.deb` CLI location; the checkpoint
  4 packaging observation (machine-global
  `~/.config/zcode-acp/sandbox.json` on first run) still stands. ZCode
  stays disabled.

### DeepSeek — upstream discussion linked; committed-text limit confirmed in both versions

- Upstream discussion
  [#9928](https://github.com/deepseek-ai/deepseek-harness/discussions/9928)
  ("ACP: opt-in incremental `agent_message_chunk` /
  `agent_thought_chunk` while a response streams", opened 2026-10-17)
  confirms the design from the agent side: ACP updates are derived from
  the committed `assistant/message`, raw provider deltas stay off the
  wire, and a client sees nothing until the whole model response
  finishes (a second ACP host reports the same ~28 s empty-bubble
  behavior). An opt-in incremental mode is proposed but **not shipped**.
- Independently re-verified in source this round:
  `dsh-v0.2.3-alpha.2`'s `packages/acp/acp/src/updates.ts` is still
  headed "Standard ACP updates derived from committed DSH session
  events" — `assistantUpdates` converts one **committed**
  `assistant/message` event's blocks in order, exactly like 0.2.2-rc.5.
- DeepSeek therefore stays disabled with the true limit stated (whole
  committed messages, both probed versions, upstream tracking link) in
  the registry blocker and here. **RocKIT never synthesizes streaming**
  from the committed messages: the incremental-streaming acceptance
  check stays failed until upstream ships real deltas.

## Supervisor review round 2 · 2026-11-28

- **Date:** 2026-11-28 · **OS:** Linux x64 (`linux 6.x`, Node v24.22.3) ·
  **Scope:** the Claude 0.100.3 cancellation-compatibility claim from
  checkpoint 3, which this round corrects. No protocol, registry
  enablement, or scope change: Claude stays enabled, the blocked
  providers (DeepSeek, ZCode, stock Pi) keep their blockers, and the
  latest permission/cleanup/auth concurrency fixes are untouched.
- **Method:** the supervisor reran the real **unscoped `claude-agent-acp`
  0.100.3** (isolated throwaway install, as in checkpoint 3) through the
  same fixture/MCP harness as checkpoint 4 — real adapter, real
  `AcpAgentAdapter`, real RO-Crate MCP server through ACP session setup,
  spaced-path crate, scripted Anthropic-messages model fixture with a
  dummy API key.

### Result — 7/7, including Stop

| Check | Result |
| --- | --- |
| Negotiation + session setup | **v2** |
| First turn | completed; reply correct |
| Incremental streaming | observed while running |
| Cancel mid-turn (Stop) | **streaming observed, `session/cancel` notification acknowledged, status ready after** |
| Same chat accepts another prompt | completed |
| RO-Crate MCP tool call | real `read_crate` round trip returning the fixture root title |
| Close kills the owned process tree | the SDK-spawned `claude` CLI child and the MCP server exited |

### Why the checkpoint 3 note was wrong

The checkpoint 3 probe sent `session/cancel` as a **JSON-RPC request**
(with an id, awaiting a response) and received `-32601 Method not found`.
The ACP cancellation operation is a **notification** (no id, no response),
which is what RocKIT's Stop actually sends (`JsonRpcChildProcess.notify`),
and 0.100.3 handles it: the turn ends and the session returns to ready.
The -32601 therefore demonstrated only that the adapter does not answer
an incorrectly shaped request-style cancellation — not a user-facing Stop
failure. The registry's availability note and this document are corrected
accordingly; the recommendation to install the maintained
`@agentclientprotocol/claude-agent-acp` release stands (newer fixes,
actively published), but old unscoped 0.100.3 installs are not broken for
Stop and need no urgent reinstall.

**Local fixture vs hosted, kept distinct:** like every checkpoint 4 round,
this rerun used the scripted model fixture — the adapter, ACP protocol,
streaming, cancellation, permission prompts, and the RO-Crate MCP round
trip are real, but the model weights are scripted and no hosted Claude
auth/platform behavior (OAuth, quota, hosted-model quality) was exercised.
Hosted verification remains user-provided, for 0.100.3 and 0.113.0 alike.

## ZCode enablement round · 2026-11-28 (checkpoints 5–6)

- **Date:** 2026-11-28 · **OS:** Linux x64 (Node v24.22.3) · **Scope:**
  ZCode only. The registry flips ZCode to enabled with a required-runtime
  gate on the headless CLI; DeepSeek and Pi keep their existing blockers
  untouched.
- **Runtime:** published npm bridge `zcode-acp-server@0.96.3` (the latest
  release, published 2026-11-27; no newer exists) and the official
  `ZCode-4.0.0-linux-x64.deb` CLI (app-server `0.18.0`, selectively
  extracted by checkpoint 5 — no installation). Everything ran isolated
  under `/tmp/opencode/zcode-fix-cp5` and `/tmp/opencode/zcode-cancel-cp6`
  (own `HOME`/`XDG_CONFIG_HOME`/`ZCODE_HOME` tree, loopback-only model
  endpoint, no repo writes, no global installs, no sudo, no real
  credentials).

### Checkpoint 5 — the authentication blocker removed for fixtures, 7/7 twice

Round 2's "no local model can be substituted" was true for the bridge's
own provider writer but not for the CLI's config schema: the app-server
boots a personal fixture provider when the personal provider table
(`$ZCODE_HOME/v2/provider_config.json`) carries the two fields the
bridge's writer cannot produce — `group: "standard-personal"` on the
provider rule and `enabled: true` on the model rule — together with the
dual provider-table env vars the bridge injects itself
(`ZCODE_BUILTIN_PROVIDER_CONFIG_FILE`/`ZCODE_PERSONAL_PROVIDER_CONFIG_FILE`,
verbatim-path branch). With that config, the full live acceptance passed
**7/7 twice** through the real shared ACP client
(`/tmp/opencode/zcode-fix-cp5/probe-b-final.log`, `probe-b-final2.log`).
This is a **testing-only** path (a probe fixture standing in for hosted
credentials); it changes nothing about what real users need — the hosted
GLM sign-in.

### Checkpoint 6 — cancel acceptance tightened, 12/12 three consecutive runs

Checkpoint 5's informational note claimed the cancelled turn's tail
reappeared as the next reply and a ~60 s gap preceded the MCP turn. Both
were **fixture artifacts, not bridge/backend behavior**, and are retracted:

- The cp5 fixture's `decide()` matched `/1 to 500/` before
  `/exactly the word again/` in the CLI's legitimate combined
  interruption message (interrupted prompt + marker + new prompt), so the
  fixture re-staged the 500-number stream for the again turn. Wire
  evidence: the long-turn request was aborted ~874 ms after the stop
  (`/tmp/opencode/zcode-fix-cp5/probe-b-fixture-requests.jsonl`, entries
  2–3), proving the cancelled stream had ended long before its natural
  end.
- `cancel-acceptance-cp6.js` fixes the fixture (distinctive markers
  matched before stream patterns, connection-lifecycle logging) and
  tightens every assertion. Results — **12/12, three consecutive runs**
  (one early-stream cancel, two mid-stream cancels;
  `cancel-acceptance-run1/2/3.log`):

| Check | Result (run 3; runs 1–2 identical) |
| --- | --- |
| Negotiation + session setup | PASS — wire version 1 |
| Warm-up turn (exact 1..20 reply) | PASS |
| Incremental streaming | PASS — 4 growth events |
| Long turn streaming when cancelled | PASS — 4 chars at cancel |
| `cancel()` acknowledged | PASS — 26 ms (bound 5 000 ms) |
| Session ready after cancel | PASS — 26 ms |
| Model connection aborted at cancel (not natural, not failure) | PASS — `CLIENT-ABORTED`, 3/505 events, 286 ms |
| Next prompt opens a NEW model request after the closed stream | PASS — first opened 1 125 ms after close |
| Distinctive exact reply `again`, separate message | PASS |
| No cancelled-stream residue in the next turn | PASS — message frozen 4→4 chars |
| RO-Crate MCP tool call after the cancel cycle | PASS — real `read_crate` + permission answer |
| Close kills the owned process tree | PASS — pid+starttime identity, 3 descendants |

The CLI log shows the full abort chain (`session/stop received` →
`model.sdk.stream.failed` 16 ms later → `turn failed: "Turn was
cancelled."`); the bridge's escalation ladder (`session/close`, drain
gate) stayed dormant — the 0.18.0 app-server registers its abort
controller and honors `session/stop` (the bridge's "Aug-28 app-server"
note does not apply to this CLI).

### The enablement change

`acp-provider-registry.ts` (ZCode descriptor):

1. **Required runtime gate.** The npm bridge alone is not a usable
   launch: every turn runs through the headless CLI the bridge spawns.
   The new `resolveCompanions` hook resolves it exactly like the
   published bridge's own `discoverZcodeBin` (`backend/resolve.js`),
   conservatively: an explicit absolute `ZCODE_BIN` (used verbatim by the
   bridge; a set-but-broken value is reported as a misconfigured missing
   runtime, never silently re-discovered), then PATH **where that rule
   is correct** — never on Linux, whose official packages install the
   desktop launcher as `zcode` on PATH and whose bridge rule accepts only
   JS entries, a property an extension-less PATH name cannot prove
   without resolving its symlink target — then the official desktop-app
   bundle locations in the bridge's own order (Linux
   `/opt/ZCode`/`/usr/share/zcode`/`/usr/lib/zcode`, macOS
   `/Applications` + `~/Applications`, Windows
   `%LOCALAPPDATA%\Programs\ZCode` + `%ProgramFiles%`).
2. **Exact resolved launch target.** The launch pins the resolved CLI
   through `ZCODE_BIN` (the bridge's own verbatim contract), the same
   determinism `PI_ACP_PI_COMMAND` gives Pi.
3. **Low-privilege default.** `ZCODE_ACP_MODE=build` is set only when the
   user made no environment choice. The bridge's precedence — its user
   config `session.mode` first (`config/settings.js`
   `initialSessionMode()`), then the env var, then the unrestricted
   `yolo` default — means the default replaces only `yolo`. A user's own
   `ZCODE_ACP_MODE` (any value, including `yolo`) flows through the
   inherited environment untouched, and the shared client's inherited
   fail-closed manual-approval enforcement (`require-manual`) stays the
   guard for a session that still auto-approves; build-mode sessions
   surface the bridge's real `session/request_permission` round trips
   (verified live in every cp6 run).
4. **No setting overrides.** The launch adds nothing else:
   `ZCODE_HOME`, `ZCODE_PROVIDER`, `ZCODE_MODEL`,
   `ZCODE_ENDPOINT_ORIGIN`, credentials, and the default model stay
   exactly as the user's environment and bridge config have them.
5. **Acceptance flipped.** `acceptanceReady`/`blocker` removed; the
   availability note states the mode default and the hosted sign-in
   requirement.

Tests: `test-acp-provider-registry.js` covers installed/missing/
misconfigured runtime and the platform PATH rules (Linux launcher on PATH
refused, macOS/Windows PATH accepted, misconfigured and relative
`ZCODE_BIN` reported, user `ZCODE_ACP_MODE` never overridden, `.zcode`
settings folders never implying availability); `test-native-agent-service.js`
covers the service-level gate (bridge without CLI refuses the chat and
names the missing runtime; the still-blocked Pi keeps the launch-path
blocker).

### Kept limits (explicit)

- **Hosted credentials are unverified by design.** The fixture proves the
  full protocol path — negotiation, streaming, cancellation, resume
  affordances, MCP, permissions — everything except the hosted GLM
  handshake itself. No hosted access is claimed; the first real sign-in
  is user-provided.
- **Local-model substitution is a fixture-only path.** The bridge's
  provider writer cannot produce a 4.0-visible personal provider
  (missing `group`, deletes `enabled: true`); relevant only to testing,
  never to hosted users.
- **Windows:** custom-install directories the bridge reads from the
  registry are outside the conservative mirror (the two standard install
  roots cover the default installer); such installs work when the user
  names the CLI with `ZCODE_BIN`. **macOS:** PATH hits are accepted like
  the bridge accepts them; the bundle paths cover the normal drag-to-
  Applications install. **Linux:** a JS-entry CLI reachable only through
  a symlinked PATH name is not resolvable by the pure detection context —
  `ZCODE_BIN` names it explicitly.
- **First-turn MCP race** (cp5 informational, unchanged): the CLI's
  `WaitForMcpServers` connects MCP ~1 s after the very first turn; a
  first-prompt MCP flow needs a warm-up turn.
- The bridge's stop-escalation ladder (`session/close` after 5 s, drain
  gate, 90 s bound) exists for older backends and stayed dormant with
  app-server 0.18.0.

### Reproducing the acceptance

```sh
# 1. Isolated bridge install (public npm; engines >= 22):
mkdir -p '/tmp/zcode-install' && cd '/tmp/zcode-install'
npm install zcode-acp-server@0.96.3

# 2. Official CLI, selectively extracted from the .deb (no installation):
mkdir -p /tmp/zcode-unpacked/opt/ZCode/resources
dpkg-deb --fsys-tarfile ZCode-4.0.0-linux-x64.deb | \
  tar -x -C /tmp/zcode-unpacked opt/ZCode/resources/glm/zcode.cjs

# 3. Fresh isolated tree + schema-perfect fixture provider config
#    (cp6's setup-isolated-tree.sh; writes only under its own root).

# 4. Run the tightened acceptance (12 checks) three times:
node cancel-acceptance-cp6.js   # -> 12/12 live checks passed
```

Artifacts: `/tmp/opencode/zcode-cancel-cp6/` (README, probe, fixture,
three run logs, wire evidence, isolated tree with CLI + bridge logs) and
`/tmp/opencode/zcode-fix-cp5/` (checkpoint 5 probe, deb extraction
evidence, dual-env catalog probe).

### Post-patch integration verification — 13/13 twice

After the enablement patch, the supervisor ran a 13-check integration
verification twice: first against the prepared build
(`/tmp/opencode/zcode-enable-verify/verify-enablement-trial.log`), then
re-verified against the repo's own compiled lib on the committed
successor (`verify-enablement-final.log`, exit 0). Checks covered: the
real `detectAcpProviderLaunch`/availability scan resolving the launch,
the `ZCODE_BIN` pin and the `ZCODE_ACP_MODE=build` default, a real
warm-up turn (exact 1..20 reply), a `read_crate` tool turn surfacing a
real `session/request_permission` round trip (answered allow_once), the
crate title in the reply, `dispose()` killing the owned process tree
(pid+starttime identity), the user's own `ZCODE_ACP_MODE=yolo` flowing
through inheritance with the launch adding no mode of its own, the
then-current yolo refusal by the manual-approval enforcement, and a
misconfigured `ZCODE_BIN` leaving the launch unresolved and named by the
availability scan. Artifacts: `/tmp/opencode/zcode-enable-verify/`
(README, probe, fixture, both run logs, wire evidence).

**What 12/12 ×3 and 13/13 ×2 are — and are not.** Both verifications are
**Linux protocol/local-fixture integration evidence**: the real bridge,
the real official CLI, the real shared ACP client and registry, real
RO-Crate MCP round trips, on Linux x64 with a deterministic loopback
model fixture standing in for hosted credentials. They are explicitly
**not**: app-quit behavior evidence (backend shutdown, Electron quit
paths), saved-history evidence (stored-chat persistence and reopen
flows), hosted-credential evidence (the real GLM sign-in, quota, and
hosted-model behavior), or platform-release evidence (no Windows or
macOS install was ever run — the Windows bundle path is source-verified
only, and the Windows registry custom-install locations stay outside the
conservative mirror).

## ZCode mode vocabulary and stale-record gating round · 2026-11-28

- **Date:** 2026-11-28 · **OS:** Linux x64 (Node v24.22.3) · **Scope:**
  the ZCode permission-mode classification, plus the service/widget
  stale-record and chat-switch fixes of the same review round.
- **Method:** read-only source analysis of the installed official CLI
  (`ZCode-4.0.0-linux-x64.deb` → `opt/ZCode/resources/glm/zcode.cjs`,
  app-server 0.18.0) and the published bridge 0.96.3 dist, plus the
  mock-peer test matrix below. No new live runs; the acceptance evidence
  of the rounds above still stands.

### ZCode `guarded` and `edit` auto-approve — closed with a verified manual `build`

The CLI's own permission checker settles the mode semantics:

| Mode | CLI behavior (zcode.cjs) | Classification |
| --- | --- | --- |
| `yolo` | `allow(... "Yolo mode bypasses permission prompts")` | auto-approving (already matched) |
| `guarded` | the same yolo allow path (one-time approval only on AST-recognized dangerous shell commands) | **auto-approving — was misclassified as manual** |
| `edit` | `checkEditMode` auto-allows file-edit tools (`"Edit mode allows file edit tools"`), build-checks the rest | **auto-approving — was misclassified as manual** |
| `build` | asks for critical/high-risk tools (`"Critical risk tools require explicit approval"`); live-verified permission round trips in every cp6 run | the verified manual mode |
| `plan` | read-only planning, more restrictive than build | untouched (never switched away, never widened) |

The fix is vocabulary-driven, not name-driven: the registry's ZCode
launch carries `autoApprovingModeValues: ['guarded', 'edit']` and
`manualModeValues: ['build']` into the shared client, whose
manual-approval enforcement now classifies a ZCode session starting in
(or resuming into) `guarded`, `edit`, `yolo`, `bypass`, or `auto` as
auto-approving and switches it — before any prompt — to the first
verified manual value the peer's vocabulary offers (`build`), through
the wire's own switch request (`session/set_mode` on v1, including the
bridge's `modeId` spelling; `session/set_config_option` with the `id`
type discriminator on v2, the response's current value verified). The
switch is session-scoped: the bridge's stored user config
(`session.mode`) and the user's `ZCODE_ACP_MODE` are never rewritten —
a retained guarded/yolo choice keeps flowing through inheritance and
keeps its stored settings; the RocKIT chat session itself is what runs
in `build`. A vocabulary that offers no verified manual value, or a
rejected switch, fails session setup with an actionable error and zero
prompts (fail closed), naming the verified manual modes it looked for.

This supersedes the round 2 statement that "none of the advertised
modes is a manual permission choice, so … the enforcement would refuse a
yolo session": `build` is the manual choice, so such sessions are
switched (verified through the switch response/acceptance) instead of
refused — the refusal remains for vocabularies without a manual value.
Consequently the 13/13 verification's yolo-refusal check (B) reflects
the previous behavior; with this round, a retained yolo/guarded/edit
session is switched to `build` before its first prompt (mock-peer tests
below cover both wire shapes the published bridge actually sends: the
v1 `modes` state with `currentModeId`/`availableModes`, and the
v2-shaped `configOptions` with `id`/`category "mode"` — the bridge sends
both in `session/new`).

Tests (`test-acp-lifecycle.js`): bridge-shaped guarded (both wire
shapes) switched to `build` before any prompt; retained yolo and edit
switched; a build session running without a switch; a vocabulary
without `build` failing closed with zero prompts and zero switch
requests; a rejected switch failing closed; the v2 shape verified
through the switch response. Registry tests cover the vocabulary
reaching the launch and other providers keeping the generic detection.

### Windows PATH shims and the availability crash

Two registry fixes from the same review: on Windows, the headless CLI's
PATH resolution now accepts only a directly spawnable `zcode.exe` — the
published bridge launches the pinned non-JS `ZCODE_BIN` itself with no
shell (`[zcodeBin, app-server, --stdio]`, `backend/resolve.js`) and
Node refuses `.cmd`/`.bat` shims on a direct spawn, so an npm-style
`zcode.cmd` must not be pinned; with only a shim on PATH, resolution
continues to the desktop bundle's `zcode.cjs` (which the bridge runs
through an explicit Node). And an availability scan no longer crashes
for a descriptor whose runtime pieces resolve only through the custom
resolver (no by-name companions, no custom hint): the missing-runtime
detail falls back to a generic sentence naming the install hint.

### Stale-record gating (persistence and events)

Close, delete, and clear now revoke a live record — removing it from
the session map and releasing its writer slot — **before** disposing its
adapter, and `publish`/`notify` gate on active-record identity plus
writer-slot ownership: a late callback of a disposed adapter (a send
rejection settling after close, stderr from a process that outlived the
protocol close, a late sign-in completion) can neither resurrect a
deleted/cleared chat, overwrite the writer that took over the stored
chat, nor fire events for a session id no widget holds. Closing a chat
keeps its real transcript: the closing writer's final snapshot — with
the streaming state disposal just finalized — is written once as part
of the close itself. The chat widget symmetrically ignores send,
refresh, and sign-in completions that settle after the user switched to
another chat, and the timeline now shows the two system notices that
matter (the actionable read-only reason and the new-provider-session
note) as notices while keeping every other system message out of the
timeline. Covered by service tests (late rejection/completion after
close while a new writer has sent; delete/clear preventing
resurrection; close keeping the finalized transcript; late sign-in),
widget view-model specs (notice selection, completion staleness), and
the existing suite (175 passing).

## Independent-review corrections round 2 · 2026-11-28

Eight focused corrections from the second independent review of the
enablement round, each with a regression:

1. **Delete/clear leaves no transcript JSON behind.** Deleting a resumed
   chat through its live id now resolves the stored identity first, so the
   index entry and the stored transcript file removed are the chat's own —
   previously a nonexistent live-id file was removed while the stored JSON
   survived, reopenable and re-indexable. Clearing chat history removes
   every cleared stored chat's file, not only those with live records:
   closed chats' transcripts no longer survive on disk behind the cleared
   index. Late recreations stay guarded by the revoke-before-disposal and
   writer-slot rules (service tests: delete-by-live-id of a resumed chat;
   clear removes closed chats' files).
2. **Rename survives the closing writer.** A rename through the stored id
   (the id the history listing shows) now syncs every live record of that
   stored chat, so the open writer's sanctioned final persist on close
   keeps the new title instead of restoring the one captured at reopen
   (service test: close-after-stored-id-rename keeps the title).
3. **A disposed widget neither leaks sessions nor fires stale side
   effects.** A `startSession` settling after dispose (history reopen,
   fresh start, first open) closes its late-returned backend session —
   record and writer slot included; a refresh settling after dispose is
   dropped entirely, and the Dataverse replacement prompt chain gains an
   entry guard, so a gone widget never runs it (pure rule
   `widgetAcceptsSessionCompletion` + specs; widget wiring delegates to
   it).
4. **ZCode manual mode fails closed on both wire shapes.** A v1 peer
   sending an empty/mode-less `configOptions` array alongside its `modes`
   state is now classified from the modes it reports instead of silently
   running auto-approving; and a verified manual vocabulary accepts only
   the requested value — a v2 switch answer reporting a different,
   unverified mode, or no mode state at all, fails setup before any
   prompt, while the unspecified v1 `set_mode` answer is checked whenever
   it does report state (mock-peer tests for all three shapes).
5. **An explicit Windows `ZCODE_BIN` shim is a named misconfiguration.**
   The bridge spawns the pinned CLI directly with no shell and Node
   refuses `.cmd`/`.bat` there, so an absolute shim value is rejected like
   any broken explicit value — reported as the missing runtime, never
   silently re-discovered behind the configured value (registry tests:
   shim rejected with the named hint; `.exe`/`.cjs` still resolve).
6. **A production DeepSeek checkout directory resolves.** The is-file
   `exists` predicate rejects directories by design, so the detection
   context gains a directory predicate and the configured checkout is
   validated through it: with the checkout and `pnpm` in place the launch
   resolves and the availability scan shows the real upstream
   incremental-streaming blocker, still disabled (registry test with a
   real temp directory).
7. **Shared JSON-RPC stdout decodes UTF-8 incrementally.** A multibyte
   character split across stdout chunk boundaries is reassembled through
   a `StringDecoder` instead of being corrupted into replacement
   characters per chunk; framing, stderr passthrough, and every bound
   stay unchanged (lifecycle test drives a real child writing a JSON
   line split mid-em-dash).
8. **Biome:** the new formatting deviations this round's changed lines
   introduced (view-model spec, service/lifecycle/registry tests) are
   fixed; the files' pre-existing biome diagnostics are untouched.

**Verification.** agent-launcher suite 184/184 node tests plus 22/22
view-model/spec mocha checks (three service, four lifecycle, two registry
tests added); `yarn test:integration:mcp` green (transport touched); the
package compiles clean; and a real-bridge mode-switch verification passed
**23/23** (`/tmp/opencode/zcode-mode-switch-verify/`, isolated tree): for
each of the user's own `ZCODE_ACP_MODE` = guarded/edit/yolo, the real
bridge 0.96.3 + official .deb CLI session was switched to the verified
manual `build` before any prompt, completed a warm-up turn, and surfaced a
real `read_crate` permission round trip; a wire capture confirms the real
0.96.3 `session/new` carries both the configOptions mode entry and the v1
`modes` state. **Limits:** Linux protocol/local-fixture integration
evidence only (loopback model fixture for hosted GLM credentials); no
app-quit, saved-history, hosted-credential, or Windows/macOS evidence; the
checkpoint-5 package proof for `defe6b62` that preceded this round ended
its `package-linux` log at `executeElectronAsar started` with no
packaged-codex/packaged-desktop phase run — the packaging-side outcome is
the supervisor thread's to read, and this round changed no packaging
inputs.

## Normal Linux package verification · 2026-11-28

- **Source:** `27724-ACP-implementation` at `f4a9c53c`, Linux x64. The
  `@electron/asar` safeguard script reported `ASAR safeguards already in
  place` before packaging. The directory package was built with
  `electron-builder --linux dir --publish never`, with `NODE_OPTIONS`
  removed and without the earlier temporary ASAR injection. Builder exited
  0. This verifies the repository's normal packaging dependency patch, not
  an unpatched upstream `@electron/asar` install.
- **Archive integrity:** `app.asar` has 1,122,437,461 bytes, 157,540 packed
  entries, and 3,886 unpacked entries. Its physical size covers the highest
  packed offset and the header; `package.json` extracts successfully.
- **Packaged Codex:** the packaged executable, run as Node without
  `CODEX_PATH` or a standalone `codex` command, negotiated ACP **v2** with
  the bundled adapter and reached the sign-in state (exit 0).
- **Packaged desktop:** in a fresh profile and a RO-Crate path containing
  spaces, with no global Codex CLI, RocKIT opened the embedded Codex chat
  and displayed **Sign in** (exit 0). This verifies packaged launch,
  discovery, and the unauthenticated UI path; it does not claim an
  authenticated model turn.
- **Packaged history:** after that unauthenticated send, History listed one
  saved Codex chat. Selecting it reopened the persisted authentication
  message and **Sign in** action (exit 0). The prompt was not persisted as
  a sent turn because authentication prevented dispatch. Closing the test
  app left no packaged Electron or Codex ACP process visible in the process
  table.
- **Existing terminal path:** a disposable Codex CLI stub placed in the
  test-only `/usr/bin` overlay was detected by the packaged app. After the
  user-facing **Add Configuration** choice, **Open in Terminal** opened a
  shell in the spaced RO-Crate path and invoked that stub with RocKIT's
  session instructions (exit 0). No real Codex CLI or other provider's
  terminal command was exercised by this check.
- **Active-turn quit:** a test-only `opencode acp` entry point in that overlay
  ran the repository's scripted ACP peer. The packaged OpenCode chat made a
  v2 initialization attempt, negotiated v1 on a fresh connection, created
  a session, and sent a prompt that the peer held running. Closing RocKIT
  during that turn terminated the peer process (exit 0). This checks
  packaged process cleanup with an active ACP turn; the peer is a protocol
  fixture, not a hosted OpenCode model.
- **Tests and review:** the latest agent-launcher suite passed **214/214**
  on the recorded commit; the focused ASAR file passed **9/9**.
  `yarn build:electron` exited 0 with the repository safeguard applied.
  An independent review of `f4a9c53c` found no new concrete defect in the
  five-anchor safeguard or sampled shared-client, registry, and Codex paths.

The enabled-provider evidence elsewhere in this report remains scoped to
the pinned Linux versions and local acceptance probes: Codex 2.12.1,
Claude adapter 0.113.0, OpenCode 2.4.2, Gemini CLI 0.71.1, Qwen Code
0.28.7, ZCode bridge 0.96.3 with the official 4.0.0 CLI, and Pi through
the explicitly configured MCP-forwarding adapter. Stock Pi ACP stays
unavailable because it does not forward the RO-Crate MCP server. DeepSeek
remains disabled under the user's separate-work decision.

**Remaining release evidence:** no Windows/macOS packaged run or hosted
credential turn was available on this VM. The packaged desktop smoke above
does not exercise a hosted authenticated turn or the other providers'
**In terminal** commands. Those checkpoint-5 checks
must be completed before claiming release verification across the plan's
supported targets. The user will smoke test the branch on Windows and a
colleague will smoke test it on macOS; this report claims Linux verification
only until their results are available.

## Windows and macOS smoke handoff

Use a package built from this branch's current commit (record its full SHA,
installer type, OS version, and CPU architecture). This branch is **not
pushed**, so an installer built from the published branch would test older
code. A fresh test profile and a disposable RO-Crate whose path contains
spaces make discovery and path handling observable without disturbing a
normal profile.

For each installed provider, record the local adapter/CLI version and the
negotiated ACP version. Codex should appear with **no standalone Codex CLI**;
Claude, OpenCode, Gemini, Qwen, and ZCode need their local entry points.
ZCode also needs its desktop headless CLI. Pi requires the explicitly
configured MCP-forwarding adapter (`ROCKIT_ACP_PI_ADAPTER`); stock `pi-acp`
must remain unavailable. DeepSeek remains out of this round.

1. Open **In RocKIT** for the provider. If it is unavailable, capture the
   exact install, authentication, or protocol message instead of treating
   those as the same failure.
2. Send a prompt and confirm text appears incrementally and the turn
   completes. Send a longer prompt, click **Stop** during output, then send
   another prompt in the same chat.
3. Ask for the crate root title **using the RO-Crate MCP tool**. Confirm a
   real `read_crate` activity/tool call and the fixture's exact title;
   a plain-text guess or direct file read does not count.
4. Close and reopen that chat from History. Confirm the transcript is
   readable with no duplicate messages; note whether native provider
   resume occurs or RocKIT starts a new provider session with a notice.
5. Quit RocKIT while a turn is active. Confirm the app and its ACP process
   and provider children exit. For agents that have **In terminal**, launch
   that entry too and confirm its existing MCP setup flow still works.

Record each provider as `pass`, `blocked` (with the exact prerequisite), or
`fail` (with the first failing step). For a failure, retain the app error
text and sanitized logs, the detected executable path, provider version,
wire version, OS/architecture, and the shortest reproduction steps. Do not
include login tokens or API keys. Windows should include a path with spaces
and a supported `.cmd` entry point such as OpenCode; ZCode's `ZCODE_BIN`
must instead name a directly spawnable CLI, not a `.cmd` shim. macOS should
record whether the package and provider are arm64 or x64.

## DeepSeek embedded chat enablement · 2026-12-01

DeepSeek Harness is available in RocKIT when its ACP entry point is
installed. RocKIT detects `dsh` from PATH (including the npm global bin) or
the Windows desktop app's bundled `resources/runtime/cli/bin/dsh.cmd`, and
launches it with `--profile acp` through the shared ACP client. The existing
`ROCKIT_ACP_DEEPSEEK_CHECKOUT` source-checkout option takes precedence; it
runs `pnpm dsh --profile acp` from the checkout while the ACP session uses
the crate directory. Install the desktop app, run
`npm install -g @deepseek-ai/dsh`, or provide a built source checkout.
Configure `DEEPSEEK_API_KEY` or the provider route in the DSH ACP profile.

The earlier live probe of published 0.2.2-rc.5 established session setup,
turns, cancellation, RO-Crate MCP, and process cleanup. Its streaming check
still fails: DSH sends completed assistant messages over ACP, so text can
appear only after a message finishes. RocKIT discloses this in the provider
availability detail and renders the committed messages as received; it does
not fabricate incremental output. The new Windows fixture test covers
detected `dsh` launch, ACP session setup, prompt dispatch, and close through
the shared client. On Windows with DeepSeek Harness desktop 0.2.2-rc.5,
the actual bundled `dsh.cmd` was detected, negotiated ACP v1, created a
session in a spaced temporary crate directory with empty MCP configuration,
and completed `session/close` without signing in. A hosted authenticated
turn and live RO-Crate MCP round trip remain unverified on this machine.

## Windows Pi detection follow-up · 2026-12-01

The MCP-forwarding Pi adapter built from the pinned `da62bb7` revision was
installed as `pi-acp.cmd` on PATH alongside Pi 1.7.0. Its ACP v1 initialize
advertised MCP forwarding, and a Pi ACP prompt completed against a configured
GLM 5.3 provider. The running RocKIT backend had started before the
`ROCKIT_ACP_PI_ADAPTER` user environment variable was added, so its menu
still hid Pi: the previous availability rule accepted only an explicitly
configured adapter, even when the PATH entry was the verified build.

RocKIT now probes every detected Pi ACP entry point during availability
refresh, regardless of whether it came from PATH or
`ROCKIT_ACP_PI_ADAPTER`. An MCP-forwarding build becomes available only
after the bounded initialize probe confirms its wire capability; the stock
adapter remains unavailable. The launch rechecks the exact command before
opening chat. Registry and service tests cover both the accepted PATH build
and a rejected stock-shaped PATH build. The real Windows RO-Crate MCP tool
round trip still needs an app-level check after the running backend reloads.
