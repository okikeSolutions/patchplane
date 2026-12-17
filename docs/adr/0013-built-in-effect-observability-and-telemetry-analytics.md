# Bake Effect-native observability, metrics, and T3-style telemetry analytics into V2 from Phase 0

Status: accepted, 2026-12-17. Completes the greenfield V2 architecture contract alongside [ADR 0011](0011-vendor-agnostic-effect-cluster-workflows-effect-ui-and-alchemy-sandboxes.md), [ADR 0012](0012-verifier-core-independence-budget-ledger-report-projection-and-stage2-security.md), [V2 Effect boundaries](../v2-effect-boundaries.md), and [V2 security by design](../v2-security-design-reference-2026-11-22.md).

## Context

When starting the clean V2 rewrite from zero legacy code, retrofitting tracing, metrics, and product telemetry later leaves blind spots across distributed cluster entities, workflows, sandboxes, and multi-interface handoffs. Following Effect Days 2026 operational practices ("metrics indicate *that* something is wrong; traces and structured logs indicate *how* it went wrong; design spans for humans and LLMs will follow") and T3 Code's Effect-native `AnalyticsService` architecture, observability and telemetry must be first-class Effect services in `packages/observability` built in Phase 0—while strictly enforcing Patchplane's deny-by-default redaction and provenance boundaries.

## Decision

### 1. Dedicated Phase-0 Package (`packages/observability`)

- Introduce `packages/observability` as a foundational vendor-agnostic package imported by `packages/core`, `packages/plugins`, and `apps/*` from Commit #1 (with concrete OTLP / Cloudflare / ingest exporters wired strictly at the `packages/plugins` and `apps/*` boundary).
- Every runtime entrypoint, `ChangeRequestEntity` RPC, `OrganizationInboxEntity` stream, `Workflow`/`Activity`, HTTP/MCP handler, `SandboxProvider` call, and Stage-2 runner callback is instrumented by default.

### 2. Three Effect-Native Pillars

1. **OpenTelemetry Spans, Structured Logs & `DefectReporter` (*how* something went wrong).**
   - Every service method and boundary operation uses named `Effect.fn("...")` spans and `RpcInstrumentation` middleware so trace trees are immediately legible to both humans and debugging agents (`ChangeRequest.command`, `Authority.verifyWebAuthn`, `SourceFetch.tarball`, `Verifier.derivePhase1`, `Verifier.adaptPhase2`, `Sandbox.execute`, `Sandbox.cleanupReadback`, `Report.publishGitHub`).
   - Wire `@effect/platform-cloudflare`'s `CloudflareTracer` on Cloudflare Workers Paid and standard OTLP exporters on self-hosted runners; route unhandled defects through a structured `DefectReporter` and structured JSON logger.
2. **Effect Metrics (*that* something is wrong).**
   - Define domain metrics in `packages/observability/src/Metrics.ts` using native Effect `Metric.counter`, `Metric.histogram`, and `Metric.gauge`:
     - *Counters:* `patchplane.attempt.outcome` (`passed | failed | tampered | cancelled`), `patchplane.auth.denied`, `patchplane.mcp.grant_denied`, `patchplane.sandbox.leaks_reconciled`, `patchplane.queue.dead_lettered`.
     - *Histograms:* `patchplane.attempt.active_ms`, `patchplane.webauthn.stepup_ms`, `patchplane.handoff.time_to_report_ms`.
     - *Gauges:* `patchplane.budget.reserved_cents`, `patchplane.sandboxes.active`, `patchplane.inbox.sse_subscribers`.
3. **T3-Style `AnalyticsService` (best-effort product & handoff telemetry).**
   - Define `AnalyticsService` as a `Context.Service` (`record(event, properties?, options?)`, `flush`, `recordOrgSurface`) with a zero-IO noop/in-memory fake `Layer` for tests.
   - Implement resilient, bounded Effect-native delivery:
     - Bounded `Ref` ring-buffer (`maxBufferedEvents: 1_000`, dropping oldest on overflow) and a `Semaphore.make(1)` flush lock so concurrent flushes never duplicate batches.
     - `SecureRandom.uuidV7()` per event for ingest-side idempotent deduplication.
     - Jittered exponential backoff (`2s` base → `5m` ceiling, `30m` max batch retry window), `10s` per-request send timeout, and immediate drop (without tight-loop retry) on non-retryable HTTP `400`, `401`, and `413` responses.
     - Opt-out hierarchy: respect CI environment detection, `Do-Not-Track`, and org/deployment telemetry policy—where policy can only switch telemetry **off**, never force it on.
   - **Host-aware flush drivers (same `AnalyticsService` port):**
     - *Self-hosted long-lived runners:* periodic `Effect.forkScoped` flush loop (`10s`) plus `Effect.addFinalizer` graceful shutdown flush (`1s` timeout).
     - *Cloudflare Workers Paid:* request- and DO-alarm-scoped flush via `ctx.waitUntil` (never relying on background fibers surviving past isolate/request completion).

### 3. Hard Security, Redaction & Provenance Boundaries

- **Telemetry is never provenance:** `AnalyticsService`, OTel traces, metrics, and logs are strictly best-effort operational and product insight—never a provenance or Patch Report evidence store (PostgreSQL + R2 own authoritative truth). A telemetry failure, timeout, or buffer overflow must **never** fail or block a verification attempt, decision, or cleanup.
- **Normative Redaction Firewall:** wrap all tokens, API keys, virtual metering keys, and presigned URLs in `Redacted<string>`. Apply a deny-by-default sanitizer across all OTel span attributes, structured logs, `AnalyticsService` event properties, and persisted workflow/queue error encodings that strips `mcp.session.id`, `Authorization`/`Cookie` headers, presigned URLs, raw diffs/prompts/command payloads, and raw provider exception causes.
- **Mechanical CI enforcement:** run a secret-pattern scanner test in `bun run verify` over emitted OTel spans, structured logs, captured `AnalyticsService` batches, and persisted workflow/queue error encodings.

## Consequences

- Every greenfield V2 feature ships with end-to-end human- and LLM-readable traces, SLO/alert metrics, and handoff-funnel analytics from Phase 0 without vendor lock-in.
- Long-lived self-hosted runners and serverless Cloudflare Workers share one `AnalyticsService` and `Observability` contract with host-appropriate flush lifecycles.
- Operational telemetry remains strictly isolated from provenance truth and protected by mechanical redaction tests.
