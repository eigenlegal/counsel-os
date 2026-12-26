# Contributing to Counsel OS v2

Thank you for contributing to Counsel OS v2.

## Prerequisites

- [Bun](https://bun.sh/) `1.3.14+`
- Node/Electron dependencies are installed automatically via `bun install`.

## Local Verification

Before opening a pull request, run:

```bash
bun install --frozen-lockfile
bun run typecheck
bun run --cwd apps/web build
bun run --cwd apps/desktop build
bun run --cwd apps/desktop build:daemon
bun test packages/*/src apps/*/src
```

On macOS, `bun test apps/desktop/src/electron.smoke.test.ts` launches the real Electron app, verifies preload and daemon connection, and confirms zero orphan processes remain on exit.

## Security & Privacy Changes

Any change touching `WorkspaceStore`, `resolveMatterPolicyLive`, `computeDisallowedMatters`, `ProviderRouter`, `ExternalMcpManager`, OAuth callbacks, or Electron `security.ts` must include a regression test demonstrating the boundary holds.
