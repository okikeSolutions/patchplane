-- Patchplane V2 Phase 2A: Verifier Check Sets, Challenge Lineage, Atomic Budget Ledgers & Report Projection Fencing
-- Governed by ADR 0011, ADR 0012, and docs/v2-security-design-reference-2026-11-22.md.

CREATE TABLE IF NOT EXISTS derived_check_sets (
  organization_id TEXT NOT NULL REFERENCES organizations(organization_id) ON DELETE RESTRICT,
  check_set_id TEXT NOT NULL,
  change_request_key TEXT NOT NULL CHECK (split_part(change_request_key, ':', 1) = organization_id),
  digest TEXT NOT NULL CHECK (digest ~ '^[a-f0-9]{64}$'),
  requirement_version INTEGER NOT NULL CHECK (requirement_version > 0),
  base_sha TEXT NOT NULL CHECK (base_sha ~ '^[a-f0-9]{40}$'),
  frozen_intent_digest TEXT NOT NULL CHECK (frozen_intent_digest ~ '^[a-f0-9]{64}$'),
  bindings_json TEXT NOT NULL,
  challenge_parent_digest TEXT CHECK (challenge_parent_digest IS NULL OR challenge_parent_digest ~ '^[a-f0-9]{64}$'),
  challenge_reason TEXT,
  created_at_ms BIGINT NOT NULL,
  PRIMARY KEY (organization_id, check_set_id),
  UNIQUE (organization_id, change_request_key, digest),
  FOREIGN KEY (organization_id, change_request_key) REFERENCES change_requests(organization_id, change_request_key) ON DELETE RESTRICT
);

CREATE TABLE IF NOT EXISTS derived_check_challenges (
  organization_id TEXT NOT NULL REFERENCES organizations(organization_id) ON DELETE RESTRICT,
  challenge_id TEXT NOT NULL,
  change_request_key TEXT NOT NULL CHECK (split_part(change_request_key, ':', 1) = organization_id),
  prior_check_set_digest TEXT NOT NULL CHECK (prior_check_set_digest ~ '^[a-f0-9]{64}$'),
  prior_outcome TEXT NOT NULL CHECK (prior_outcome IN ('passed', 'failed', 'tampered', 'cancelled', 'incomplete')),
  reason TEXT NOT NULL CHECK (btrim(reason) <> ''),
  regenerated_check_set_digest TEXT NOT NULL CHECK (regenerated_check_set_digest ~ '^[a-f0-9]{64}$'),
  challenged_by_user_id TEXT NOT NULL,
  challenged_at_ms BIGINT NOT NULL,
  PRIMARY KEY (organization_id, challenge_id),
  CHECK (prior_check_set_digest <> regenerated_check_set_digest),
  FOREIGN KEY (organization_id, change_request_key) REFERENCES change_requests(organization_id, change_request_key) ON DELETE RESTRICT,
  FOREIGN KEY (organization_id, change_request_key, prior_check_set_digest)
    REFERENCES derived_check_sets(organization_id, change_request_key, digest) ON DELETE RESTRICT,
  FOREIGN KEY (organization_id, change_request_key, regenerated_check_set_digest)
    REFERENCES derived_check_sets(organization_id, change_request_key, digest) ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS derived_check_challenges_by_cr_time
  ON derived_check_challenges (organization_id, change_request_key, challenged_at_ms, challenge_id);

CREATE TABLE IF NOT EXISTS change_request_budgets (
  organization_id TEXT NOT NULL REFERENCES organizations(organization_id) ON DELETE RESTRICT,
  installation_id TEXT NOT NULL CHECK (installation_id ~ '^[0-9]+$'),
  change_request_key TEXT NOT NULL CHECK (
    split_part(change_request_key, ':', 1) = organization_id
    AND split_part(change_request_key, ':', 2) = installation_id
  ),
  pr_trust_origin TEXT NOT NULL CHECK (pr_trust_origin IN ('same_repo_member', 'external_fork', 'first_time_contributor')),
  require_approval_for_fork_pr BOOLEAN NOT NULL DEFAULT TRUE,
  require_approval_for_first_time_contributor BOOLEAN NOT NULL DEFAULT TRUE,
  fork_execution_approved BOOLEAN NOT NULL DEFAULT FALSE,
  cap_micro_cents BIGINT NOT NULL CHECK (cap_micro_cents > 0),
  spent_micro_cents BIGINT NOT NULL DEFAULT 0 CHECK (spent_micro_cents >= 0),
  reserved_micro_cents BIGINT NOT NULL DEFAULT 0 CHECK (reserved_micro_cents >= 0),
  max_active_execution_ms BIGINT NOT NULL DEFAULT 1800000 CHECK (max_active_execution_ms > 0),
  active_execution_ms BIGINT NOT NULL DEFAULT 0 CHECK (active_execution_ms >= 0),
  max_challenge_rounds INTEGER NOT NULL DEFAULT 3 CHECK (max_challenge_rounds >= 0),
  challenge_rounds_used INTEGER NOT NULL DEFAULT 0 CHECK (challenge_rounds_used >= 0),
  updated_at_ms BIGINT NOT NULL,
  PRIMARY KEY (organization_id, change_request_key),
  CHECK (active_execution_ms <= max_active_execution_ms),
  CHECK (challenge_rounds_used <= max_challenge_rounds),
  FOREIGN KEY (organization_id, change_request_key) REFERENCES change_requests(organization_id, change_request_key) ON DELETE RESTRICT
);

CREATE TABLE IF NOT EXISTS org_budget_ledgers (
  organization_id TEXT NOT NULL REFERENCES organizations(organization_id) ON DELETE RESTRICT,
  scope_key TEXT NOT NULL CHECK (scope_key = 'org' OR scope_key ~ '^inst:[0-9]+$'),
  window_start_ms BIGINT NOT NULL,
  window_end_ms BIGINT NOT NULL CHECK (window_end_ms > window_start_ms),
  cap_micro_cents BIGINT NOT NULL CHECK (cap_micro_cents > 0),
  spent_micro_cents BIGINT NOT NULL DEFAULT 0 CHECK (spent_micro_cents >= 0),
  reserved_micro_cents BIGINT NOT NULL DEFAULT 0 CHECK (reserved_micro_cents >= 0),
  updated_at_ms BIGINT NOT NULL,
  PRIMARY KEY (organization_id, scope_key)
);

CREATE TABLE IF NOT EXISTS budget_reservations (
  organization_id TEXT NOT NULL REFERENCES organizations(organization_id) ON DELETE RESTRICT,
  reservation_id TEXT NOT NULL,
  installation_id TEXT NOT NULL CHECK (installation_id ~ '^[0-9]+$'),
  change_request_key TEXT NOT NULL CHECK (
    split_part(change_request_key, ':', 1) = organization_id
    AND split_part(change_request_key, ':', 2) = installation_id
  ),
  attempt_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('llm_derivation', 'llm_adaptation', 'sandbox_execution', 'android_kvm')),
  reserved_micro_cents BIGINT NOT NULL CHECK (reserved_micro_cents > 0),
  settled_micro_cents BIGINT CHECK (settled_micro_cents IS NULL OR settled_micro_cents >= 0),
  org_window_start_ms BIGINT NOT NULL,
  installation_window_start_ms BIGINT NOT NULL,
  status TEXT NOT NULL DEFAULT 'reserved' CHECK (
    status IN ('reserved', 'settled', 'cancelled_settled_confirmed', 'cancelled_kept_reserve')
  ),
  created_at_ms BIGINT NOT NULL,
  settled_at_ms BIGINT,
  PRIMARY KEY (organization_id, reservation_id),
  CHECK ((status = 'reserved') = (settled_micro_cents IS NULL AND settled_at_ms IS NULL)),
  FOREIGN KEY (organization_id, change_request_key) REFERENCES change_request_budgets(organization_id, change_request_key) ON DELETE RESTRICT
);

CREATE TABLE IF NOT EXISTS patch_reports (
  organization_id TEXT NOT NULL REFERENCES organizations(organization_id) ON DELETE RESTRICT,
  report_id TEXT NOT NULL,
  change_request_key TEXT NOT NULL CHECK (split_part(change_request_key, ':', 1) = organization_id),
  report_version INTEGER NOT NULL CHECK (report_version > 0),
  attempt_id TEXT NOT NULL,
  attempt_generation INTEGER NOT NULL CHECK (attempt_generation > 0),
  head_sha TEXT NOT NULL CHECK (head_sha ~ '^[a-f0-9]{40}$'),
  tarball_sha256 TEXT NOT NULL CHECK (tarball_sha256 ~ '^[a-f0-9]{64}$'),
  outcome TEXT NOT NULL CHECK (outcome IN ('passed', 'failed', 'tampered', 'cancelled', 'incomplete')),
  assurance_class TEXT NOT NULL CHECK (
    assurance_class IN ('executed_in_candidate_controlled_runtime', 'external_black_box', 'imported_observation')
  ),
  derived_check_set_digest TEXT NOT NULL CHECK (derived_check_set_digest ~ '^[a-f0-9]{64}$'),
  content_digest TEXT NOT NULL CHECK (content_digest ~ '^[a-f0-9]{64}$'),
  snapshot_json TEXT NOT NULL,
  projected_at_ms BIGINT NOT NULL,
  PRIMARY KEY (organization_id, report_id),
  UNIQUE (organization_id, change_request_key, report_version),
  FOREIGN KEY (organization_id, change_request_key) REFERENCES change_requests(organization_id, change_request_key) ON DELETE RESTRICT
);

CREATE TABLE IF NOT EXISTS report_artifacts (
  organization_id TEXT NOT NULL REFERENCES organizations(organization_id) ON DELETE RESTRICT,
  artifact_id TEXT NOT NULL,
  change_request_key TEXT NOT NULL CHECK (split_part(change_request_key, ':', 1) = organization_id),
  label TEXT NOT NULL CHECK (label <> ''),
  sha256 TEXT NOT NULL CHECK (sha256 ~ '^[a-f0-9]{64}$'),
  byte_size BIGINT NOT NULL CHECK (byte_size >= 0),
  availability TEXT NOT NULL CHECK (availability IN ('available', 'expired', 'missing', 'digest_mismatch')),
  assurance_class TEXT NOT NULL CHECK (
    assurance_class IN ('executed_in_candidate_controlled_runtime', 'external_black_box', 'imported_observation')
  ),
  producer_attribution TEXT NOT NULL CHECK (producer_attribution <> ''),
  expires_at_ms BIGINT NOT NULL,
  updated_at_ms BIGINT NOT NULL,
  PRIMARY KEY (organization_id, artifact_id),
  FOREIGN KEY (organization_id, change_request_key) REFERENCES change_requests(organization_id, change_request_key) ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS report_artifacts_by_cr_id
  ON report_artifacts (organization_id, change_request_key, artifact_id);

CREATE TABLE IF NOT EXISTS forge_publications (
  organization_id TEXT NOT NULL REFERENCES organizations(organization_id) ON DELETE RESTRICT,
  change_request_key TEXT NOT NULL CHECK (split_part(change_request_key, ':', 1) = organization_id),
  target_kind TEXT NOT NULL CHECK (target_kind IN ('check_run', 'pr_comment')),
  external_id TEXT NOT NULL CHECK (external_id <> ''),
  published_report_version INTEGER NOT NULL CHECK (published_report_version > 0),
  published_at_ms BIGINT NOT NULL,
  PRIMARY KEY (organization_id, change_request_key, target_kind),
  FOREIGN KEY (organization_id, change_request_key) REFERENCES change_requests(organization_id, change_request_key) ON DELETE RESTRICT,
  FOREIGN KEY (organization_id, change_request_key, published_report_version)
    REFERENCES patch_reports(organization_id, change_request_key, report_version) ON DELETE RESTRICT
);

-- Enforce append-only provenance tables for least-privilege app role (ADR 0012 §1.6, §2.1, §4.1).
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'patchplane_app') THEN
    REVOKE UPDATE, DELETE ON derived_check_sets, derived_check_challenges, patch_reports FROM patchplane_app;
  END IF;
END
$$;

-- Mandatory ENABLE + FORCE ROW LEVEL SECURITY on every Phase 2A table (S-13 / ADR 0011).
ALTER TABLE derived_check_sets ENABLE ROW LEVEL SECURITY;
ALTER TABLE derived_check_sets FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation_derived_check_sets ON derived_check_sets
  USING (organization_id = NULLIF(current_setting('app.current_org_id', true), ''))
  WITH CHECK (organization_id = NULLIF(current_setting('app.current_org_id', true), ''));

ALTER TABLE derived_check_challenges ENABLE ROW LEVEL SECURITY;
ALTER TABLE derived_check_challenges FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation_derived_check_challenges ON derived_check_challenges
  USING (organization_id = NULLIF(current_setting('app.current_org_id', true), ''))
  WITH CHECK (organization_id = NULLIF(current_setting('app.current_org_id', true), ''));

ALTER TABLE change_request_budgets ENABLE ROW LEVEL SECURITY;
ALTER TABLE change_request_budgets FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation_change_request_budgets ON change_request_budgets
  USING (organization_id = NULLIF(current_setting('app.current_org_id', true), ''))
  WITH CHECK (organization_id = NULLIF(current_setting('app.current_org_id', true), ''));

ALTER TABLE org_budget_ledgers ENABLE ROW LEVEL SECURITY;
ALTER TABLE org_budget_ledgers FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation_org_budget_ledgers ON org_budget_ledgers
  USING (organization_id = NULLIF(current_setting('app.current_org_id', true), ''))
  WITH CHECK (organization_id = NULLIF(current_setting('app.current_org_id', true), ''));

ALTER TABLE budget_reservations ENABLE ROW LEVEL SECURITY;
ALTER TABLE budget_reservations FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation_budget_reservations ON budget_reservations
  USING (organization_id = NULLIF(current_setting('app.current_org_id', true), ''))
  WITH CHECK (organization_id = NULLIF(current_setting('app.current_org_id', true), ''));

ALTER TABLE patch_reports ENABLE ROW LEVEL SECURITY;
ALTER TABLE patch_reports FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation_patch_reports ON patch_reports
  USING (organization_id = NULLIF(current_setting('app.current_org_id', true), ''))
  WITH CHECK (organization_id = NULLIF(current_setting('app.current_org_id', true), ''));

ALTER TABLE report_artifacts ENABLE ROW LEVEL SECURITY;
ALTER TABLE report_artifacts FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation_report_artifacts ON report_artifacts
  USING (organization_id = NULLIF(current_setting('app.current_org_id', true), ''))
  WITH CHECK (organization_id = NULLIF(current_setting('app.current_org_id', true), ''));

ALTER TABLE forge_publications ENABLE ROW LEVEL SECURITY;
ALTER TABLE forge_publications FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation_forge_publications ON forge_publications
  USING (organization_id = NULLIF(current_setting('app.current_org_id', true), ''))
  WITH CHECK (organization_id = NULLIF(current_setting('app.current_org_id', true), ''));
