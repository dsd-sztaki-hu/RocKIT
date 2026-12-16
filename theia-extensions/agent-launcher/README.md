# Agent Launcher

Provides RocKIT commands and UI for launching supported coding agents from the
Electron Theia application.

The extension prepares agent workspaces, opens integrated terminals, manages
RocKIT agent instructions, and helps configure the RO-Crate MCP server for
supported agent runtimes.

Embedded agent chat runs local ACP entry points over stdio through a shared
ACP client
([`src/node/acp-agent-adapter.ts`](src/node/acp-agent-adapter.ts)). The client
negotiates ACP v2 first and falls back to a fresh v1 connection (with the v1
`initialize` payload) for agents that only speak v1, then normalizes session
setup, streaming, tool activity, turn completion, cancellation, permission
requests, and teardown into the chat model. Provider differences are reduced
to launch configuration: the Codex and Claude ACP adapter JavaScript packages
are shipped with RocKIT, while their native CLIs are user-installed; both are
resolved through the registry in
[`src/node/acp-provider-registry.ts`](src/node/acp-provider-registry.ts)
(only a detected, usable entry point makes a provider available; nothing is
installed or fetched at launch time). The bundled Claude adapter launches the
user's `claude` CLI (`CLAUDE_CODE_EXECUTABLE`), and the bundled Codex adapter
launches the user's `codex` CLI (`CODEX_PATH`). Other providers are discovered
on PATH and in their documented install locations.
RocKIT supplies the RO-Crate MCP proxy to each ACP session, so embedded chat
does not need to write the user's agent MCP configuration. The terminal
launch also uses the user's installed agent CLIs and their user-level MCP
configuration. Saved chats retain their ACP session ID and resume the provider
session when available; older chats fall back to their stored transcript.
Agent permission requests are surfaced in the chat and never approved
automatically. Authentication failures are decorated with the provider's
sign-in instructions. Chat close and backend shutdown ask the agent to close
the session where the negotiated version supports it and then bound the
process cleanup — the process group plus every descendant that daemonized
out of it, with PID-reuse-safe follow-up kills — keeping Windows agent
processes hidden. Local probe evidence for the supported
providers is recorded in
[`docs/acp-provider-probes-27724.md`](docs/acp-provider-probes-27724.md).

## Development

```bash
yarn build
yarn test
```

## Packaging embedded chat

The Electron build ships the ACP adapter JavaScript packages but does not
bundle the native Claude or Codex CLI executables. Users install their own
`claude` (Claude Code 2.1.328 or newer) and `codex` CLIs; RocKIT resolves
them and passes `CLAUDE_CODE_EXECUTABLE` / `CODEX_PATH` to the adapters.
On macOS, use `yarn workspace electron-app dist:mac:arm64` or
`dist:mac:x64`; on Linux, use `yarn workspace electron-app dist:linux` on
the target architecture. Each user signs in to their own agent account after
installing RocKIT.

## Authorship

This package is maintained by SZTAKI, Department of Distributed Systems
(<https://dsd.sztaki.hu>).

Contact: [rockit@dsd.sztaki.hu](mailto:rockit@dsd.sztaki.hu).

Individual contributors are listed in `package.json`.

## License

This package is licensed under the Apache License, Version 2.0. See
[LICENSE.md](../../LICENSE.md) for details.
