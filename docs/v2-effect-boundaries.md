# V2 Effect boundaries

Accepted architecture contract, 2026-11-22, updated 2026-12-17. Enforcement is required work on every V2 branch. See [ADR 0009](adr/0009-use-foldkit-and-enforce-effect-native-boundaries.md), [ADR 0010](adr/0010-postgres-single-store-and-cloud-only-verification.md), [ADR 0011](adr/0011-vendor-agnostic-effect-cluster-workflows-effect-ui-and-alchemy-sandboxes.md), [ADR 0012](adr/0012-verifier-core-independence-budget-ledger-report-projection-and-stage2-security.md), [ADR 0013](adr/0013-built-in-effect-observability-and-telemetry-analytics.md), and [V2 security by design](v2-security-design-reference-2026-11-22.md).

## Default

Authored asynchronous application work uses Effect v4 throughout the UI, services, adapters, CLI, MCP, tests, and Alchemy infrastructure. Effect owns typed failures, retries, streams, scoped resources, interruption, and cleanup. Pure synchronous computation and rendering do not need artificial Effect wrappers.

Pure **`effect/ui`** (`effect/ui/Component`, `effect/ui/Command`, `effect/ui/Subscription`, `effect/ui/UiSchema`, `effect/ui/Mount`, `effect/ui/html/Html`, `effect/ui/html/BrowserHost`, `effect/ui/kit`) owns the standalone Web Decision Inbox model, state transitions, DOM rendering, and Effect commands/subscriptions—including live SSE or WebSocket updates from `OrganizationInboxEntity`. No Foldkit wrapper or React Islands are needed; do not introduce a parallel UI store or Promise-based networking, verification, or approval workflows. Local synchronous presentation state is permitted. Authorization remains strictly server-enforced via WebAuthn step-up, and the hosted Web Decision Inbox sets `Permissions-Policy: tools=()` by default as defense-in-depth (never as an authorization boundary).

Third-party implementation internals may use Promises. That does not authorize Patchplane-authored Promise orchestration. Prefer native Effect integrations, such as `@effect/sql-pg`, `effect/workflow`, `effect/cluster`, `effect/persistence/PersistedQueue`, `effect/ui`, `@effect/platform-cloudflare`, and Alchemy per-provider Effect bindings (`CreateSandbox`, `alchemy/Sandbox` handles). A broad `Effect.tryPromise` around Promise-based business logic does not make that logic compliant.

## Exceptions

Outside an explicitly registered exception, do not author async/await workflows, Promise constructors/combinators/chains, or detached asynchronous work. Promise conversion at an external framework or SDK contract is limited to the smallest justified boundary. Raw `Effect.runPromise`, `Effect.runPromiseExit`, `Effect.runSync`, `Effect.runSyncExit`, `Effect.runFork`, and `Effect.runCallback` are banned across the repository (`patchplane/no-raw-effect-run`); host entry points must execute Effects through a scoped `ManagedRuntime` (`ManagedRuntime.make(...)`), `BunRuntime.runMain(...)`, or `@effect/vitest`. `Effect.tryPromise` is a narrow boundary tool, not a general escape hatch.

Each exception must record:

- A stable ID and exact file/symbol or call site. No package-wide wildcard.
- The external contract and why a native Effect alternative cannot currently serve it.
- The allowed conversion and its limits, with no application orchestration inside the bridge.
- Typed failure mapping, interruption behavior, and cleanup ownership. State unsupported cancellation explicitly.
- Boundary tests and the exact static-check allowance associated with the ID.
- A review/removal condition, such as an upstream native integration becoming available.

Convenience, existing code, and a framework name are insufficient justifications. V1 exceptions are not automatically accepted for V2.

### Approved V2 Promise Exceptions

- **`simplewebauthn-server-promises`** (`packages/plugins/src/webauthn/simplewebauthn-verifier.ts`, `SimpleWebAuthnVerifierLive`, `kind: "try-promise"`, `expectedCount: 4` in `config/effect-boundaries.json`):
  - **External contract & justification:** `@simplewebauthn/server@14.2.1` (`generateAuthenticationOptions`, `verifyAuthenticationResponse`, `generateRegistrationOptions`, `verifyRegistrationResponse`) uses Web Crypto async APIs for FIDO2 / WebAuthn CBOR, COSE, and attestation/assertion verification. No Effect-native WebAuthn verifier library exists, and hand-rolling CBOR/COSE/signature verification violates Patchplane's security-by-design rule.
  - **Conversion limits:** Strictly four leaf `Effect.tryPromise` calls wrapping the four `@simplewebauthn/server` entry points. Zero application orchestration, retries, or persistence live inside the Promise callbacks.
  - **Typed error mapping & interruption:** Every rejection maps to `WebAuthnVerificationError` (`Schema.TaggedError`). `@simplewebauthn/server` does not accept an `AbortSignal`, so in-flight Web Crypto calls cannot be cancelled mid-verification; cleanup ownership remains in the surrounding Effect scope with no leaked resources.
  - **Boundary tests & static allowance:** Verified by `packages/plugins/src/webauthn/simplewebauthn-verifier.test.ts` (real ECDSA P-256 COSE key generation/signing/verification and negative L3 cases) and enforced to exact `expectedCount: 4` by `patchplane/no-unregistered-promise-boundary` + `tests/architecture/architecture-boundaries.test.ts`.
  - **Removal condition:** Remove if an audited Effect-native WebAuthn server verification package replaces `@simplewebauthn/server`.

## Required enforcement

Compiler diagnostics, Oxlint, and architecture checks must reject unregistered Promise orchestration, unregistered runtime entry points, and stale exception allowances, and enforce these security-by-design boundaries mechanically:

- **Effect LSP + `tsrs` (`@effect/tsgo`) with all rules enabled:** configure `@effect/tsgo` together with `tsrs` per [Effect-TS/tsgo](https://github.com/Effect-TS/tsgo) (`effect-tsgo setup`) as the **sole** TypeScript language server (`effect-tsgo tsrs --lsp --stdio`, never alongside upstream `tsgo`), typecheck via `effect-tsgo tsrs --noEmit`, and run type-aware Oxlint on `tsrs` via `effect-tsgo --tsrs-lint oxlint --type-aware`. Enable **all** Effect LSP and Oxlint rule categories (`strict`, `correctness`, `antipattern`, `effect-native`, `style`, and `maintainers`) as errors—including `diagnostics: true`, `ignoreEffectWarningsInTscExitCode: false`, and `ignoreEffectErrorsInTscExitCode: false` in `tsconfig.json`. Do **not** disable `unstableApiUsage` or `experimentalApiUsage` globally; permit only the exact intentional V2 modules (`effect/cluster`, `effect/workflow`, `effect/persistence/PersistedQueue`, `effect/ui`, `effect/ai`, `@effect/platform-cloudflare`) via `allowedUnstableApis` and `allowedExperimentalApis`.
- **Core vendor-agnosticism:** `packages/core` must not import cloud, Alchemy, or vendor SDK packages, and UI modules must not import backend plugins or execute server-only orchestration directly; shared view/event contracts in `@patchplane/contracts` are allowed.
- **Sandbox wrapper ban:** ban importing `@alchemy.run/ai` (`AI.Sandboxes`) anywhere in `packages/*` or `apps/*`; all sandbox lifecycle calls must flow through Patchplane's `SandboxProvider` port wrapping per-provider `CreateSandbox` bindings.
- **Cluster gateway & RPC header hygiene:** ban exposing `@alchemy.run/effect-cluster`'s `PoolWorker` HTTP RPC gateway publicly on Cloudflare, require `subdomain: { enabled: false, previewsEnabled: false }` on internal Workers, ban forwarding credentials (`Authorization`, `Cookie`) or trusted actor claims in cluster RPC headers, and ban `"untilExecuted"` deduplication on verification `PersistedQueue`s.
- **Database & Hyperdrive configuration drift:** assert in infra/CI tests that the control-plane Hyperdrive binding sets `caching: { disabled: true }` and `sslmode: "verify-full"`, uses a least-privilege application DB role with `FORCE ROW LEVEL SECURITY` (never the Neon owner role), and protects production audit branches against accidental `alchemy destroy`.
- **Client UI XSS / CSS injection guardrails:** lint/architecture checks must ban passing untrusted view-model fields into `effect/ui/html` `attrs()` or `.style()`/`attr("style", ...)` and enforce `https:`-only (or sandboxed artifact-origin) URL validation on untrusted links/images.
- **Secret & telemetry redaction:** require `Redacted<string>` for tokens, keys, and presigned URLs, and run a secret-pattern scanner test over emitted OpenTelemetry spans, structured logs, captured `AnalyticsService` batches ([ADR 0013](adr/0013-built-in-effect-observability-and-telemetry-analytics.md)), and persisted workflow/queue error encodings (including `mcp.session.id`).

Test meaningful `effect/ui` components, commands, subscriptions, and DOM behavior via `effect/ui/testing/Story`, `effect/ui/html/testing/TestHtmlHost`, and `effect/ui/html/testing/HtmlLocator`, plus service results, typed failure handling, stale results, interruption on disposal, and cleanup at registered bridges. Apply the same exception discipline to Alchemy deployment code and test helpers.

Wave 1 proved enforcement on Effect `4.1.5`, `@effect/tsgo` `0.73.2`, `tsrs` `7.1.0-beta.tsrs3`, Oxlint `1.94.0`, and Oxfmt `0.79.0`. The clean V2 rewrite per [ADR 0011](adr/0011-vendor-agnostic-effect-cluster-workflows-effect-ui-and-alchemy-sandboxes.md) targets `effect@4.2.x+`, `@effect/platform-cloudflare`, `effect/ui`, Alchemy `2.0.0-beta.88+`, `@effect/tsgo@0.78.0+`, `tsrs@7.1.0-rc.3+`, and `oxlint@1.97.0+` with all Effect LSP + `tsrs` rules enabled, re-proving complete gate enforcement before claiming compliance.
