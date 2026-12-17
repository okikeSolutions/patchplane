# Contributing to Patchplane

Thanks for helping improve Patchplane.

## Development setup

```sh
bun install --frozen-lockfile
bun run verify:unit
```

Put local secrets in `.env.local` (never committed) or deployment secret stores.

## Before opening a PR

Run the repository verification gates:

```sh
bun install --frozen-lockfile
bun run verify:unit
bun run verify
```

`verify:unit` checks the pinned toolchain, `effect-tsgo` typechecking, type-aware `oxlint`, Knip dead-code analysis, `oxfmt --check`, and unit/DOM tests. `verify` adds architecture and integration tests.

Read:

- [AGENTS.md](./AGENTS.md) for the V2 contribution and architecture protocol,
- [docs/v2-migration-spec.md](./docs/v2-migration-spec.md) for product and interface parity contracts,
- [docs/v2-security-design-reference-2026-11-22.md](./docs/v2-security-design-reference-2026-11-22.md) for normative security controls,
- [docs/v2-effect-boundaries.md](./docs/v2-effect-boundaries.md) for enforced Effect-native and `effect/ui` rules,
- [docs/philosophy.md](./docs/philosophy.md) for product decision principles, and
- [REVIEW.md](./REVIEW.md) for the PR risk checklist.

## Project boundaries

- Keep `packages/core` 100% vendor-agnostic (no cloud, Alchemy, or provider SDK imports).
- Keep provider implementations in `packages/plugins` and Alchemy deployment composition in `apps/infra`.
- Keep orchestration Effect-native; register and test every unavoidable Promise bridge under [docs/v2-effect-boundaries.md](./docs/v2-effect-boundaries.md).
- Do not introduce new environment variables unless they are genuinely required secrets or deployment inputs.

## Pull requests

Please include:

- a concise summary,
- validation commands and results,
- notes on any schema, migration, or security-boundary impact.
