# T3 Code documentation

T3 Code is the open-source control plane for coding agents: bring your own
provider subscription, work from desktop, web, or mobile, and keep control of
your code and Git workflow.

## Get started

- [Install T3 Code and connect your first provider](./user/install.md)
- [Choose a permission mode](./user/permission-modes.md)
- [Use keyboard shortcuts](./user/keybindings.md)

## Work with agents

- [Write prompts and use the composer](./user/composer.md)
- [Organize projects and threads](./user/thread-sidebar.md)
- [Review usage](./user/usage.md)
- [Anonymous usage data](./user/telemetry.md)
- [Customize a project icon](./user/project-settings.md)
- [Mobile appearance](./user/mobile-appearance.md)
- [Environment themes](./user/environment-theme.md)
- [Remote access](./user/remote-access.md)
- [Keeping app and server in sync](./user/updating.md)
- [Source control integrations](./user/source-control.md)
- [Background service (Linux)](./user/background-service.md)
- Providers: [Codex](./user/providers-codex.md) · [Claude](./user/providers-claude.md) · [OpenCode](./user/providers-opencode.md)

## Providers

- [Install and authenticate a provider](./user/install.md#providers)
- [Codex](./user/providers-codex.md)
- [Claude Code](./user/providers-claude.md)

## Ship code

- [Source control and pull requests](./user/source-control.md)

## Use T3 Code anywhere

- [Connect remotely](./user/remote-access.md)
- [Mobile app appearance](./user/mobile-appearance.md)
- [Run a Linux background service](./user/background-service.md)
- [Keep the app and server in sync](./user/updating.md)

Mobile app setup: [apps/mobile/README.md](../apps/mobile/README.md)

---

## Working on T3 Code

Everything below is for maintainers. Setup lives in the [root README](../README.md);
policy in [CONTRIBUTING.md](../CONTRIBUTING.md); agent rules in [AGENTS.md](../AGENTS.md).

- [Architecture overview](./internals/overview.md)
- [Workspace layout](./internals/workspace-layout.md)
- [Glossary](./internals/glossary.md)
- [Scripts](./internals/scripts.md)
- [Connection runtime](./internals/connection-runtime.md)
- [Voice input](./internals/voice-input.md)
- [Providers](./internals/providers.md)
- [Remote environments](./internals/remote.md)
- [Server updates](./internals/server-updates.md)
- [Resource telemetry](./internals/resource-telemetry.md)
- [Product analytics](./internals/product-analytics.md)
- [Environment auth](./internals/environment-auth.md)
- [T3 Connect](./internals/t3-connect.md)
- [CI gates](./internals/ci.md)
- [Engineering work artifacts](./internals/work-artifacts.md)

### Runbooks

- [Release](./operations/release.md)
- [Observability](./operations/observability.md)
- [Relay observability](./operations/relay-observability.md)
- [Mobile app store screenshots](./operations/mobile-app-store-screenshots.md)
