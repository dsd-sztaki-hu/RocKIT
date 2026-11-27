# Agent Launcher

Provides RocKIT commands and UI for launching supported coding agents from the
Electron Theia application.

The extension prepares agent workspaces, opens integrated terminals, manages
RocKIT agent instructions, and helps configure the RO-Crate MCP server for
supported agent runtimes.

Embedded Codex chat runs the pinned `@agentclientprotocol/codex-acp` adapter
using ACP v2 over stdio. RocKIT supplies the RO-Crate MCP proxy to each ACP
session, so embedded Codex chat does not need to write the user's Codex MCP
configuration. The terminal launch still uses the user's installed Codex CLI
and its user-level MCP configuration. Saved chats retain their ACP session ID
and resume the provider session when available; older chats fall back to their
stored transcript.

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
