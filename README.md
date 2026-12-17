# Patchplane

**Agent-first verification platform** that turns pull requests into evidence-backed Patch Reports.

Patchplane independently derives and executes verification checks against maintainer-approved requirements in isolated cloud sandboxes, then presents one honest Patch Report across four first-class interfaces — **Web Decision Inbox**, **GitHub**, **CLI**, and **MCP** — without reopening agent conversations or executing untrusted code on personal devices.

## Core V2 Principles

- **Starts at Change Requests:** verification runs only against an existing PR/MR with frozen candidate identity (commit SHA + delivered tarball digest).
- **Maintainer-owned authority:** agents propose requirements and checks but cannot weaken requirements, self-authorize, or bypass WebAuthn step-up on human-attested decisions.
- **Independent verifier core:** Phase-1 check intents and oracles are frozen from the base tree before Phase-2 adaptation; execution runs in a fresh isolated sandbox with canary tamper detection and deterministic platform judging.
- **Cloud-only hostile execution:** untrusted code, builds, and native Android verification (two-stage Linux APK build + hardened Stage-2 cloud KVM) never touch personal devices.
- **Vendor-agnostic Effect-native architecture:** `packages/core` depends strictly on `effect/cluster`, `effect/workflow`, `effect/persistence/PersistedQueue`, and abstract `effect/sql/SqlClient`. PostgreSQL (`@effect/sql-pg`), pure `effect/ui`, and modular Alchemy layers allow swapping hosts (Cloudflare Workers Paid DOs via `@effect/platform-cloudflare/AlchemyCloudflareCluster` or self-hosted Postgres runners), object storage (R2 / S3 / MinIO / Tigris), and sandbox providers (`@alchemy.run/daytona`, E2B, Modal, etc.).

## Documentation Map

- [V2 Specification](docs/v2-migration-spec.md) — product requirements, Interface Parity Contract, and testing gates.
- [Security by Design](docs/v2-security-design-reference-2026-11-22.md) — normative threat model and security controls verified against `effect@4.2.1` and `alchemy@2.0.0-beta.88`.
- [V2 Effect Boundaries](docs/v2-effect-boundaries.md) — Effect v4, `effect/ui`, and mechanical architecture/lint enforcement rules.
- [Architecture Decision Records (`docs/adr/0002`–`0013`)](docs/adr/) — notably [ADR 0011](docs/adr/0011-vendor-agnostic-effect-cluster-workflows-effect-ui-and-alchemy-sandboxes.md) (cluster/workflows/pure `effect/ui`/sandboxes), [ADR 0012](docs/adr/0012-verifier-core-independence-budget-ledger-report-projection-and-stage2-security.md) (verifier core, budget ledger, report projection, Stage-2 KVM), and [ADR 0013](docs/adr/0013-built-in-effect-observability-and-telemetry-analytics.md) (Phase-0 Effect observability, metrics, and T3-style `AnalyticsService`).
- [Glossary](GLOSSARY.md) & [Product Philosophy](docs/philosophy.md).
- [Contribution Guide](AGENTS.md), [Contributing](CONTRIBUTING.md), [Review Checklist](REVIEW.md), and [Security Policy](SECURITY.md).

## Current Status

- **Wave 1 (Epic `#8`, PRs `#9`–`#15`):** completed V2 plumbing stack proof (`bun run verify`, live Neon Postgres 17 integration, live Alchemy `infra:plan`).
- **Wave 2 (Clean V2 Rewrite):** application code is paused through `2027-02-28` per the owner's Masterplan; the rewrite implements [ADR 0011](docs/adr/0011-vendor-agnostic-effect-cluster-workflows-effect-ui-and-alchemy-sandboxes.md) and [ADR 0012](docs/adr/0012-verifier-core-independence-budget-ledger-report-projection-and-stage2-security.md).

## Verification Commands

```sh
bun install --frozen-lockfile
bun run verify:unit   # toolchain, typecheck, lint, knip, fmt:check, unit + DOM tests
bun run verify        # full non-credentialed gate
```
