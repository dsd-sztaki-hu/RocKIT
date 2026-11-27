# Agent Launcher

Provides RocKIT commands and UI for launching supported coding agents from the
Electron Theia application.

The extension prepares agent workspaces, opens integrated terminals, manages
RocKIT agent instructions, and helps configure the RO-Crate MCP server for
supported agent runtimes.

Embedded Codex chat runs the pinned `@agentclientprotocol/codex-acp` adapter
over stdio through a shared ACP client
([`src/node/acp-agent-adapter.ts`](src/node/acp-agent-adapter.ts)). The client
negotiates ACP v2 first and falls back to a fresh v1 connection (with the v1
`initialize` payload) for agents that only speak v1, then normalizes session
setup, streaming, tool activity, turn completion, cancellation, and teardown
into the chat model. Process launch details live in per-provider launch
configuration; Codex is configured in
[`src/node/native-agent-service-impl.ts`](src/node/native-agent-service-impl.ts).
RocKIT supplies the RO-Crate MCP proxy to each ACP session, so embedded Codex
chat does not need to write the user's Codex MCP configuration. The terminal
launch still uses the user's installed Codex CLI and its user-level MCP
configuration. Saved chats retain their ACP session ID and resume the provider
session when available; older chats fall back to their stored transcript.
Chat close and backend shutdown ask the agent to close the session where the
negotiated version supports it and then bound the process cleanup, keeping
Windows agent processes hidden. Local probe evidence for the supported
providers is recorded in
[`docs/acp-provider-probes-27724.md`](docs/acp-provider-probes-27724.md).

## Development

```bash
yarn build
yarn test
```

## Authorship

This package is maintained by SZTAKI, Department of Distributed Systems
(<https://dsd.sztaki.hu>).

Contact: [rockit@dsd.sztaki.hu](mailto:rockit@dsd.sztaki.hu).

Individual contributors are listed in `package.json`.

## License

This package is licensed under the Apache License, Version 2.0. See
[LICENSE.md](../../LICENSE.md) for details.
