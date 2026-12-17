# Specify the V2 verifier core, independence boundary, budget ledger, report projection, and Stage-2 security

Status: accepted, 2026-12-17 (security-hardened after source-verified dual audit). Completes the V2 architecture contract alongside [ADR 0004](0004-derive-verification-from-approved-requirements.md), [ADR 0005](0005-automate-bounded-verification-with-advisory-reports.md), [ADR 0007](0007-make-approval-prompting-user-configurable.md), [ADR 0011](0011-vendor-agnostic-effect-cluster-workflows-effect-ui-and-alchemy-sandboxes.md), and [V2 security by design](../v2-security-design-reference-2026-11-22.md).

## Context

Wave 1 proved the control-plane plumbing (`bun run verify` 69/69 tests, live Neon Postgres 17 integration 19/19 tests, live Alchemy plan), while the actual verification core—independent check derivation, trusted git fetch, extension pinning, isolated execution, tamper-resistant verdict computation, challenge handling, budget metering, telemetry redaction, Patch Report projection, and Stage-2 runner hardening—remained underspecified at the boundary level. Without explicit invariants before Wave 2, an LLM verifier reading untrusted candidate code could be prompt-injected into writing trivial tests, candidate build/test shims could forge exit `0` or JUnit XML, a PR could supply its own verifier config via head-SHA pinning, repeated pushes or `Stop` calls could drain budgets or starve verification, and Stage-2 cloud runners could poison default-branch caches or execute hostile drivers on the runner host.

## Decision

### 1. Verifier Independence, Trusted Fetch, Extension Pinning & Tamper-Resistant Judging

1. **Extension SHA pinning (`pull_request_target`-class protection).**
   - Untrusted repo-versioned verification checks and agent configurations (`.patchplane/*`) are resolved **strictly from the target repository's default branch** (falling back to merge-base only if no default-branch definition exists; default branch always wins if they differ, so revoking a check on the default branch takes effect immediately), or from a maintainer-approved extension version—**never** from the PR head SHA.
   - Any modification to repo-versioned checks or agent configurations inside a PR is surfaced strictly as a structured proposal requiring explicit `extension activation` WebAuthn step-up before it can govern an attempt.
2. **Trusted source fetch outside execution/authoring sandboxes (zero forge tokens inside sandboxes).**
   - Patchplane never places any forge installation token inside an authoring or execution sandbox.
   - **Hosted Cloudflare Workers path (no `git` binary in Workers):** the Worker verifies the PR commit SHA (`refs/pull/<N>/head`) and computes merge-base via GitHub's authenticated REST/compare APIs using a repo-scoped `contents:read` installation token, then stream-fetches immutable **commit tarballs by exact SHA** via GitHub's tarball-by-SHA API (respecting Worker memory limits by streaming directly to R2 / sandbox handoff)—inherently avoiding git hooks, submodules, and smudge/clean filters. Because GitHub tarballs follow `git archive` semantics (`.gitattributes` `export-ignore`/`export-subst`), candidate identity binds **both** commit SHA and the SHA-256 digest of the delivered tarball. LFS pointer files are never resolved with forge tokens.
   - **Self-hosted / dedicated-fetcher path:** where Git transport is used instead of the tarball API, fetching runs in a dedicated trusted non-executing fetch worker/sandbox (never executing candidate code) with `--no-recurse-submodules`, `GIT_LFS_SKIP_SMUDGE=1`, `-c core.hooksPath=/dev/null`, `-c protocol.file.allow=never`, and disabled smudge/clean filters, delivering a clean tarball without `.git` history or PR narrative metadata into the authoring/execution sandbox.
   - **Strict archive entry & size enforcement:** reject **all symlinks, hardlinks, device/FIFO entries, absolute paths, and `..` path traversals** during tarball validation/unpacking, check copying, and artifact collection, and enforce strict file-count and total-byte caps.
3. **Two-phase derivation with frozen oracles & information-flow manifest.**
   - *Derivation phase (Phase 1):* receives the approved Acceptance Requirements and the clean repository base tree at merge-base SHA—**never** the candidate diff, `.git` history, implementing agent's transcript, or PR narrative—and emits structured check intents including **oracles, expected values, and negative controls**. Patchplane freezes Phase-1 check intents by SHA-256 digest **before** adaptation begins.
   - *Adaptation phase (Phase 2):* receives the clean candidate tree (still excluding `.git` history and PR metadata) **only** to bind concrete locations (selectors, file paths, import entrypoints) to the frozen Phase-1 check intents. Platform code deterministically diffs adapted checks against the frozen Phase-1 intents and **rejects any oracle weakening, assertion removal, or unmapped check**.
   - Every Patch Report records an **information-flow manifest** stating exactly which inputs each phase saw and embeds the **exact derived check diff/source** for human inspection.
4. **Authoring, execution, and judging are strictly separated—with canary tamper detection.**
   - Because the Phase-2 adaptation LLM reads untrusted candidate code, it is a prompt-injection target and **must never judge results or write verdicts**. The authoring sandbox has no credential or API route to write verification results.
   - The platform copies the verified derived check set into a **fresh isolated execution sandbox**; if dependencies must be installed, dependency installation runs in a separate isolated pre-test phase restricted strictly to pinned package mirrors, followed by **`networkBlockAll: true` (zero outbound network egress)** during test execution—either proving dynamic in-place egress tightening in the `SandboxProvider` conformance suite or handing off between a separate install sandbox and a zero-egress execution sandbox (blocking exfiltration from both candidate code and adapted tests).
   - Because checks execute inside the candidate's build/runtime tree (where candidate code controls `conftest.py`, `jest.config`, `package.json`, or Gradle init scripts), Patchplane hardens deterministic judging with three mandatory rules:
     1. Run **trusted canary checks that must fail** (and negative controls on merge-base); if a canary check reports passing, the entire execution is classified as **`tampered`** (never `passed`).
     2. Emit check execution results through a **supervisor channel** outside the candidate's process tree so candidate scripts cannot rewrite structured report files in place.
     3. Label the assurance class honestly in the Patch Report as **`executed in candidate-controlled runtime`** (distinguishing it from external black-box or clean-harness assertions). Free-text verifier claims never count as passing evidence.
5. **Hostile text hygiene across human and verifier surfaces.**
   - Visually delimit untrusted text (filenames, commit messages, PR titles, build logs) in the Web Decision Inbox and Patch Report, strip or neutralize Unicode bidirectional (Trojan Source) control characters and ANSI escape sequences, and never derive verdict styling from untrusted fields.
6. **Derived check set identity and reuse.**
   - Every derived check set receives a canonical SHA-256 digest bound to `(approvedRequirementVersion, baseSha, frozenIntentDigest)`.
   - Implementation-only pushes reuse the existing derived check set so results remain comparable across candidate revisions and do not re-spend derivation budget.
   - Check sets re-derive only on a requirement version change or an explicit Derived Check Challenge.
7. **Regression demonstration classification.**
   - Feasible bug-fix demonstrations execute the derived check against both **merge-base** and **candidate** (both builds count against the attempt budget) and classify flakiness across configured repetitions.
   - Recorded outcomes are strictly `demonstrated`, `not_reproducible_on_base`, `infeasible` (with explicit reason), or `tampered`. Waivers never masquerade as `demonstrated`.

### 2. Derived Check Challenge Anti-Laundering & Promotion

1. **Anti-laundering guardrails.** Challenging a check that failed the candidate and accepting a passing regeneration must not act as a waiver by attrition:
   - Challenges require a non-empty reason and are **maintainer-only** (never delegable over MCP; final confirmation requires WebAuthn step-up per [ADR 0011](0011-vendor-agnostic-effect-cluster-workflows-effect-ui-and-alchemy-sandboxes.md)).
   - Full challenge lineage (original failing check digest, reason, regenerated check digest, and prior outcome) stays permanently visible in the Patch Report.
   - Regeneration rounds are strictly capped inside the shared change-request budget.
   - For bug-fix regression checks, the regenerated check must still fail on merge-base to qualify as `demonstrated`.
2. **Check promotion is a separate write category.** Promoting a useful derived check into the repository's permanent test suite opens a GitHub App pull request and is governed as its own explicit action category (`check_promotion`, requiring WebAuthn step-up), never bundled silently with acceptance approval.

### 3. Change-Request Budget Ledger, Fork Gating, Credential Hygiene & Telemetry Redaction

1. **Change-request-level & org-level budget keying.**
   - The budget ledger is keyed **per change request across all candidates and retries** (so repeated pushes or force-pushes cannot reset spend by starting a new lineage), supplemented by rolling **organization and installation caps**, all enforced via atomic conditional `UPDATE`s in PostgreSQL.
   - **Untrusted fork / first-time PR gating:** external fork PRs and unapproved first-time contributor PRs are default-deny for automatic execution—intake records the PR and raises a Decision Inbox item while spending **zero** sandbox, LLM, or KVM compute until a maintainer approves.
2. **Reserve-then-settle metering & cancellation accounting.**
   - Every model call through the trusted metering gateway reserves worst-case cost before streaming and settles actual cost afterward to prevent concurrent overshoot.
   - The metering gateway issues short-lived, attempt-scoped virtual keys and revokes them immediately on `Stop` or budget exhaustion.
   - Because a cancelled LLM stream may still be billed by the upstream provider, cancelled reservations settle at confirmed provider usage or remain charged at the worst-case reserve—**never** releasing a reserve blindly without confirmed usage.
3. **Ban long-lived subscription credentials inside hostile sandboxes.**
   - Long-lived personal or external subscription OAuth/refresh tokens **must never enter hostile sandboxes**. Where a verifier CLI must reach an external provider endpoint without Patchplane's metering gateway, that exception requires explicit **WebAuthn authorization** under the budget-ceiling/egress policy category, is permitted **only inside the authoring sandbox** (never execution sandboxes), is restricted to the specific pinned model-provider API host in `domainAllowList`, and is injected strictly via **host-scoped secret placeholders** (such as Daytona's host-restricted secret substitution) so hostile code cannot exfiltrate tokens to arbitrary hosts; the report explicitly classifies **wall-clock active time and sandbox termination** as the only hard caps (labeling turn/token limits as advisory).
4. **Active-time accumulator.** The 30-minute active execution limit (excluding approval waits and device-queue waits) is enforced via a persisted **active-time accumulator** in Postgres, recomputing the remaining deadline after every durable wait rather than arming a single 30-minute `DurableClock.sleep`.
5. **Cancellation, `Stop` rate-limiting & cleanup separation.**
   - Per `effect/workflow`, an interrupted child workflow awaited by its parent surfaces as a defect; `VerificationAttemptWorkflow` maps explicit `Stop` / supersession cancellations to `'cancelled'` so cancellation never consumes the infrastructure retry budget.
   - To prevent verification starvation, MCP `Stop` is strictly scoped to authorized non-conflicted principals (excluding the conflicted implementing session), rate-limited per change request, and audited.
   - Sandbox cleanup runs in a terminal-state finalizer or dedicated `CleanupSandboxWorkflow` keyed by `sandboxId` with its own bounded 5-minute allowance so cleanup completes even after `Stop`.
6. **Normative telemetry, log, and error redaction.**
   - Wrap all tokens, API keys, virtual metering keys, and presigned URLs in `Redacted<string>` across domain, core, and plugin layers.
   - Redact `mcp.session.id`, `Authorization`/`Cookie` headers, presigned URLs, raw command payloads, and raw provider exception causes from OpenTelemetry spans, structured logs, and persisted workflow/queue errors (encoding only fixed domain error tags into DO SQLite and `PersistedQueue`). Enforce via a CI/test secret-pattern scanner over emitted spans and logs.

### 4. Deterministic Patch Report Projection & Publication Fencing

1. **Pure versioned projection.** The Patch Report is a deterministic, versioned projection computed purely from authoritative Postgres facts and SHA-256 artifact metadata (never mutated ad-hoc by agents or sandboxes).
2. **Expiry re-projection.** When the retention sweeper expires hosted artifacts or metadata at 7 days, it emits an expiry event that triggers re-projection so unavailable evidence is visibly marked expired rather than inspectable.
3. **Fenced forge publication.** Publishing or updating GitHub Check Runs and PR comments stores the external forge check/comment ID alongside a monotonic `reportVersion` and refuses out-of-order writes so an older publication can never overwrite a newer report.

### 5. Stage-2 Cloud Android (GitHub Actions KVM) Supply-Chain Hardening

1. **Default-branch workflow dispatch only — zero PR-head checkout.** When dispatching Stage-2 verification, Patchplane dispatches the workflow definition pinned on the **Stage-2 workflow repository's default branch** (the target repo for owner dogfooding, or the dedicated runner repo for public/multi-tenant targets)—never the PR head branch—and the Stage-2 job **never checks out the PR head**, so untrusted candidate code cannot modify runner steps or execute repo hooks.
2. **Zero secrets, zero permissions, zero `actions/cache`.**
   - The Stage-2 KVM job runs with `permissions: {}` (no `id-token`, no repository/cloud secrets) and **forbids all `actions/cache` reads and writes** (a default-branch job writing `actions/cache` would poison default-branch caches read by release workflows).
   - The `actions:write` dispatch credential stays strictly inside the trusted control plane and never enters any sandbox.
3. **Trusted-plane APK digest, Worker-mediated one-time R2 transport & safe test drivers.**
   - Stage 1 uploads the built debug APK through a trusted streaming upload path where the **trusted control plane computes and records the authoritative APK SHA-256** (never trusting a digest self-reported by the hostile Stage-1 sandbox).
   - Because native R2/S3 presigned URLs are not natively single-use and `workflow_dispatch` inputs are visible in GitHub Actions logs/UI on public repositories, Stage 2 receives only an opaque, short-lived, **Worker-mediated one-time redemption nonce** (and Stage-2 dispatch on public repos uses a private/dedicated runner repo rather than exposing credentials in public dispatch inputs). The runner redeems that nonce once against the control plane to stream-download the APK and test driver (verifying both SHA-256 digests before install) and redeems a separate one-time, size-capped upload nonce to stream diagnostic artifacts back to R2 (zero R2 bucket keys on the runner).
   - Restrict test-driver content (e.g., Maestro flows): statically **ban host-executing primitives** (`runScript`, `evalScript`, `http`) or execute the driver strictly inside an isolated guest rather than on the runner host.
4. **Authenticated callback provenance & multi-tenant isolation.**
   - At dispatch time, the control plane captures the exact `dispatchedDefaultBranchSha` and issues a unique `attemptNonce` persisted against the attempt and correlated with the dispatched `workflow_run.id` (matched via the run's dispatch/redemption handshake). The control plane verifies every Stage-2 result against the GitHub-authenticated `workflow_run.id`, `workflow_id`, `head_sha === dispatchedDefaultBranchSha` (avoiding races if the default branch advances after dispatch), and `attemptNonce` before accepting it, decodes all runner outputs as untrusted into Patchplane-owned schemas, and verifies both bound digests.
   - GitHub Actions Linux KVM is validated for initial dogfooding on owner-controlled repos (such as Arbeo). Before running Stage-2 for external/multi-tenant customers, Patchplane must isolate Stage-2 into a dedicated runner repository or swap `CloudAndroidDeviceAdapter` to a dedicated cloud KVM pool / Expo Simulators after verifying quota and Terms of Service compliance.

## Consequences

- Verifier independence, frozen Phase-1 oracles, canary tamper detection, trusted out-of-sandbox git fetch, default-branch extension pinning, change-request budget caps, telemetry redaction, report publication fencing, and hardened Stage-2 cloud mobile execution are all explicit, testable security-by-design invariants prior to Wave 2 implementation.
- Neither a prompt-injected verifier LLM, a candidate-controlled test runner, a fork PR attacker, nor a Stage-2 runner can self-certify results, poison default-branch caches, exfiltrate credentials, or bypass budgets.
