# Patchplane V2 review guide

Use this as a risk-based checklist alongside [docs/v2-security-design-reference-2026-11-22.md](./docs/v2-security-design-reference-2026-11-22.md). The goal is evidence proportionate to the change, not a ritual of running unrelated credentialed checks.

## Every change

- The change respects package boundaries (`packages/core` has zero cloud/Alchemy/provider SDK imports; `@alchemy.run/ai` `AI.Sandboxes` is never imported).
- Types, schemas, and errors remain Patchplane-owned at service boundaries.
- Tests cover the behavior being changed; negative security tests and regressions are encoded at the lowest useful layer.
- `bun run verify` passes cleanly.
- Documentation, ADRs, and acceptance claims match the implementation.
- The diff contains no secrets, generated local state, logs, or temporary files.

## Product and developer experience

Use [docs/philosophy.md](./docs/philosophy.md) as the decision framework:

- Evidence is understandable at handoff without reopening agent conversations or knowing Patchplane's internal architecture.
- Any added friction has a clear trust, security, or user-value reason.
- Failure remains safe, recoverable, visible, and free of leaked sandboxes or duplicate forge publication.
- Copy, status, hashes, evidence links, and decision attribution never imply more trust than persisted evidence supports (missing, failed, blocked, stale, expired, and `tampered` remain distinct).
- Repeated findings are encoded mechanically as types, lint rules, architecture tests, or CI gates.

## Trust, authority, and multi-tenant isolation

- External inputs (browser requests, webhooks, sandbox output, Stage-2 runner outputs) are verified and decoded into Patchplane-owned schemas before entering core workflows.
- `ChangeRequestEntity` (immutable composite key `${workosOrgId}:${installationId}:${repoNodeId}:${prNumber}`) is the sole command path; edge handlers pass reference IDs only (zero credentials or raw untrusted text in RPC headers/payloads), and `AuthorityService` re-verifies tenant and live repository authority inside the entity.
- No human-attested category (requirement approval, waiver, extension activation, policy/budget/egress change, MCP grant issuance, Derived Check Challenge, `check_promotion`) can complete on a bearer credential alone; confirmation requires WebAuthn (`userVerification: "required"`, single-use challenge bound to command digest, WYSIWYS diff from Postgres).
- MCP routes authenticate in outer `HttpRouter.middleware` (covering `initialize` and `DELETE`) with `Authorization: Bearer` only and `allowedOrigins: []`; grants are Postgres-backed and restricted to allowlisted non-acceptance config keys.
- Postgres connections use a least-privilege app role with `FORCE ROW LEVEL SECURITY`, transaction-scoped `SET LOCAL`, `sslmode: "verify-full"`, and Hyperdrive `caching: { disabled: true }`.

## Hostile execution, verifier independence, and cleanup

- Repo-versioned extensions resolve strictly from the default branch (never PR head).
- Source trees are fetched outside sandboxes with zero forge tokens entering sandboxes; archive validation rejects symlinks, hardlinks, device/FIFO entries, absolute paths, and `..` traversal.
- Phase-1 check intents/oracles freeze before Phase-2 adaptation; execution runs with canary tamper detection, supervisor result channel, and default-deny egress (`networkBlockAll: true` during test execution).
- Cleanup confirms deletion against raw provider state (`destroyed` or post-delete `NotFound`, never `"destroying"`), reconciles leaks by owner/attempt labels with no snapshot filter, and quarantines failed cleanups in the Decision Inbox.
- Budgets are enforced per change request plus rolling org/installation caps; untrusted fork/first-time PRs are default-deny for auto-execution.

## Client UI, artifacts, and telemetry

- Pure `effect/ui` views enforce strict nonce-based CSP, `https:`-only URL allowlists on untrusted links/images, hostile bidi/ANSI neutralization, and no untrusted data in `attrs()`/`.style()`.
- Raw R2 artifacts serve strictly from a separate sandboxed registrable domain (different eTLD+1) with `Content-Disposition: attachment`, `X-Content-Type-Options: nosniff`, and `CSP: sandbox; default-src 'none'`.
- All tokens, virtual keys, and presigned URLs use `Redacted<string>`; OpenTelemetry spans, logs, and persisted workflow/queue error encodings pass the secret-pattern scanner (including `mcp.session.id`).

## Validation record

PRs should state the commands run, their results, and why any relevant credentialed check was or was not run. A failed automated gate is a release blocker until fixed.
