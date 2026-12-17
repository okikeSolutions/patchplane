# Patchplane V2

Agent-first PR verification platform. Treat all candidate code, sandbox outputs, and webhooks as untrusted until verified, decoded, and authorized by the control plane. Do not inherit V1 patterns (Convex, Pi, React) or Wave 1 shortcuts (Foldkit, Bun Container, `SingleRunner`).

## Docs

- [V2 Spec](docs/v2-migration-spec.md) — product scope, interface parity, testing gates
- [Security by Design](docs/v2-security-design-reference-2026-11-22.md) — normative security invariants
- [Effect Boundaries](docs/v2-effect-boundaries.md) — Effect v4, `effect/ui`, and architecture rules
- [ADR 0011](docs/adr/0011-vendor-agnostic-effect-cluster-workflows-effect-ui-and-alchemy-sandboxes.md), [ADR 0012](docs/adr/0012-verifier-core-independence-budget-ledger-report-projection-and-stage2-security.md), & [ADR 0013](docs/adr/0013-built-in-effect-observability-and-telemetry-analytics.md) — target architecture, verifier core, & Phase-0 Effect observability/telemetry (plus `docs/adr/0002`–`0010`)
- [Glossary](GLOSSARY.md), [Philosophy](docs/philosophy.md), [Review Checklist](REVIEW.md)

## Hard Rules

- `packages/core` is 100% vendor-agnostic (Effect + `@patchplane/{domain,contracts}` only; zero cloud/Alchemy/SDK imports). Plugins live in `packages/plugins`; infra in `apps/infra`.
- `ChangeRequestEntity` is the sole command path across Web Inbox, GitHub, CLI, and MCP. No bearer-only completion for human-attested categories (WebAuthn required).
- Cloud-only hostile execution (never personal devices); default-deny sandbox egress; ban `@alchemy.run/ai` `AI.Sandboxes`; resolve extensions from default branch only; zero forge tokens in sandboxes.
- Pure `effect/ui` (zero React/Foldkit); Effect-native async code with Effect LSP + `tsrs` (`@effect/tsgo`) configured with all rule categories enabled as errors (`strict`, `correctness`, `antipattern`, `effect-native`, `style`, `maintainers`), zero warnings (`--deny-warnings`), zero ternaries (`effect/Match`), zero raw `Effect.runPromise`/`runSync`/`runFork` (use `ManagedRuntime` / `BunRuntime.runMain` / `@effect/vitest`), and every Promise bridge registered per [Effect Boundaries](docs/v2-effect-boundaries.md).
- Testing standard: example-based unit tests, `bun:test`, and UI text assertions are banned (`patchplane-tests/*`). Write only property-based tests (`it.prop` / `it.effect.prop` / `Story.check`) and structured Given-When-Then behavior scenarios (`runEffectScenario` with real `given`, `when`, `then` steps).
- Never print, commit, or paste secrets from `.env.local`.

## Commands

```sh
bun install --frozen-lockfile
bun run verify:fast   # fast gate (toolchain, typecheck, lint, knip, fmt, behavioral + architecture tests)
bun run verify        # full non-credentialed gate
```
