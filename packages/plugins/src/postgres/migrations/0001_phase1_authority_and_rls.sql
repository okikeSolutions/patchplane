-- Patchplane V2 Phase 1: Portable PostgreSQL 17 Authority Schema & Forced RLS
-- Governed by ADR 0011, ADR 0012, and docs/v2-security-design-reference-2026-11-22.md.
--
-- Security invariants:
-- 1. Application traffic runs exclusively as a least-privilege non-owner role
--    (`patchplane_app`, NOBYPASSRLS, NOSUPERUSER).
-- 2. Every tenant-scoped table enables AND forces Row Level Security
--    (`ENABLE ROW LEVEL SECURITY` + `FORCE ROW LEVEL SECURITY`) with
--    `NULLIF(current_setting('app.current_org_id', true), '')` so an empty
--    string never matches any tenant row.
-- 3. Tenant context is set strictly per transaction via
--    `SELECT set_config('app.current_org_id', $1, true)` (transaction-scoped
--    SET LOCAL, never session-level SET which leaks across Hyperdrive pooling).
-- 4. One active verification attempt per change request is enforced by a
--    partial unique index + monotonic `generation` fence.

CREATE TABLE IF NOT EXISTS organizations (
  organization_id TEXT PRIMARY KEY CHECK (organization_id <> ''),
  created_at_ms BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS change_requests (
  organization_id TEXT NOT NULL REFERENCES organizations(organization_id) ON DELETE RESTRICT,
  change_request_key TEXT NOT NULL CHECK (split_part(change_request_key, ':', 1) = organization_id),
  installation_id TEXT NOT NULL,
  repository_node_id TEXT NOT NULL,
  pull_request_number INTEGER NOT NULL CHECK (pull_request_number > 0),
  decision_version INTEGER NOT NULL DEFAULT 0 CHECK (decision_version >= 0),
  attempt_generation INTEGER NOT NULL DEFAULT 0 CHECK (attempt_generation >= 0),
  updated_at_ms BIGINT NOT NULL,
  PRIMARY KEY (organization_id, change_request_key)
);

CREATE TABLE IF NOT EXISTS repository_permissions_cache (
  organization_id TEXT NOT NULL REFERENCES organizations(organization_id) ON DELETE RESTRICT,
  repository_node_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  permission_level TEXT NOT NULL CHECK (permission_level IN ('none', 'read', 'triage', 'write', 'maintain', 'admin')),
  verified_at_ms BIGINT NOT NULL,
  PRIMARY KEY (organization_id, repository_node_id, user_id)
);

CREATE TABLE IF NOT EXISTS change_request_commands (
  organization_id TEXT NOT NULL REFERENCES organizations(organization_id) ON DELETE RESTRICT,
  command_id TEXT NOT NULL,
  decision_id TEXT NOT NULL,
  change_request_key TEXT NOT NULL CHECK (split_part(change_request_key, ':', 1) = organization_id),
  action_kind TEXT NOT NULL CHECK (
    action_kind IN (
      'requirement_approval',
      'waiver',
      'extension_activation',
      'policy_budget_egress_change',
      'mcp_grant_issuance',
      'derived_check_challenge',
      'check_promotion',
      'delegated_config_update',
      'start_verification_attempt'
    )
  ),
  actor_user_id TEXT NOT NULL,
  actor_surface TEXT NOT NULL CHECK (actor_surface IN ('web_inbox', 'github', 'cli', 'mcp')),
  actor_github_user_id BIGINT,
  actor_oauth_client_id TEXT,
  actor_token_id TEXT,
  actor_mcp_grant_id TEXT,
  expected_decision_version INTEGER NOT NULL CHECK (expected_decision_version >= 0),
  proposal_version_digest TEXT NOT NULL CHECK (proposal_version_digest ~ '^[a-f0-9]{64}$'),
  config_key TEXT,
  permission_level TEXT NOT NULL CHECK (permission_level IN ('none', 'read', 'triage', 'write', 'maintain', 'admin')),
  permission_verified_at_ms BIGINT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'pending_webauthn', 'approved', 'rejected', 'superseded', 'expired')),
  created_at_ms BIGINT NOT NULL,
  PRIMARY KEY (organization_id, command_id),
  FOREIGN KEY (organization_id, change_request_key) REFERENCES change_requests(organization_id, change_request_key) ON DELETE RESTRICT
);

CREATE TABLE IF NOT EXISTS webauthn_credentials (
  organization_id TEXT NOT NULL REFERENCES organizations(organization_id) ON DELETE RESTRICT,
  user_id TEXT NOT NULL,
  credential_id TEXT NOT NULL,
  rp_id TEXT NOT NULL,
  public_key BYTEA NOT NULL,
  sign_count BIGINT NOT NULL DEFAULT 0 CHECK (sign_count >= 0 AND sign_count <= 4294967295),
  created_at_ms BIGINT NOT NULL,
  PRIMARY KEY (organization_id, user_id, credential_id)
);

CREATE TABLE IF NOT EXISTS webauthn_challenges (
  organization_id TEXT NOT NULL REFERENCES organizations(organization_id) ON DELETE RESTRICT,
  challenge_id TEXT NOT NULL,
  change_request_key TEXT NOT NULL CHECK (split_part(change_request_key, ':', 1) = organization_id),
  command_id TEXT NOT NULL,
  actor_user_id TEXT NOT NULL,
  rp_id TEXT NOT NULL,
  nonce TEXT NOT NULL CHECK (nonce <> ''),
  expected_digest TEXT NOT NULL CHECK (expected_digest ~ '^[a-f0-9]{64}$'),
  created_at_ms BIGINT NOT NULL,
  expires_at_ms BIGINT NOT NULL CHECK (expires_at_ms >= created_at_ms AND expires_at_ms - created_at_ms <= 120000),
  consumed_at_ms BIGINT,
  proof_credential_id TEXT,
  proof_rp_id TEXT,
  proof_user_verified BOOLEAN,
  proof_sign_count BIGINT CHECK (proof_sign_count IS NULL OR (proof_sign_count >= 0 AND proof_sign_count <= 4294967295)),
  proof_presented_digest TEXT CHECK (proof_presented_digest IS NULL OR proof_presented_digest ~ '^[a-f0-9]{64}$'),
  PRIMARY KEY (organization_id, challenge_id),
  FOREIGN KEY (organization_id, change_request_key) REFERENCES change_requests(organization_id, change_request_key) ON DELETE RESTRICT,
  FOREIGN KEY (organization_id, command_id) REFERENCES change_request_commands(organization_id, command_id) ON DELETE RESTRICT
);

CREATE TABLE IF NOT EXISTS authorization_receipts (
  organization_id TEXT NOT NULL REFERENCES organizations(organization_id) ON DELETE RESTRICT,
  receipt_id TEXT NOT NULL,
  change_request_key TEXT NOT NULL CHECK (split_part(change_request_key, ':', 1) = organization_id),
  command_id TEXT NOT NULL,
  action_kind TEXT NOT NULL CHECK (
    action_kind IN (
      'requirement_approval',
      'waiver',
      'extension_activation',
      'policy_budget_egress_change',
      'mcp_grant_issuance',
      'derived_check_challenge',
      'check_promotion',
      'delegated_config_update',
      'start_verification_attempt'
    )
  ),
  actor_user_id TEXT NOT NULL,
  surface TEXT NOT NULL CHECK (surface IN ('web_inbox', 'github', 'cli', 'mcp')),
  decision_version INTEGER NOT NULL CHECK (decision_version > 0),
  verified_permission TEXT NOT NULL CHECK (verified_permission IN ('none', 'read', 'triage', 'write', 'maintain', 'admin')),
  verified_permission_at_ms BIGINT NOT NULL,
  webauthn_challenge_id TEXT,
  committed_at_ms BIGINT NOT NULL,
  PRIMARY KEY (organization_id, receipt_id),
  UNIQUE (organization_id, change_request_key, decision_version),
  FOREIGN KEY (organization_id, change_request_key) REFERENCES change_requests(organization_id, change_request_key) ON DELETE RESTRICT,
  FOREIGN KEY (organization_id, command_id) REFERENCES change_request_commands(organization_id, command_id) ON DELETE RESTRICT
);

CREATE TABLE IF NOT EXISTS verification_attempts (
  organization_id TEXT NOT NULL REFERENCES organizations(organization_id) ON DELETE RESTRICT,
  attempt_id TEXT NOT NULL,
  change_request_key TEXT NOT NULL CHECK (split_part(change_request_key, ':', 1) = organization_id),
  generation INTEGER NOT NULL CHECK (generation > 0),
  head_sha TEXT NOT NULL CHECK (head_sha ~ '^[a-f0-9]{40}$'),
  tarball_sha256 TEXT NOT NULL CHECK (tarball_sha256 ~ '^[a-f0-9]{64}$'),
  status TEXT NOT NULL CHECK (status IN ('pending', 'running', 'passed', 'failed', 'tampered', 'cancelled', 'incomplete')),
  created_at_ms BIGINT NOT NULL,
  PRIMARY KEY (organization_id, attempt_id),
  UNIQUE (organization_id, change_request_key, generation),
  FOREIGN KEY (organization_id, change_request_key) REFERENCES change_requests(organization_id, change_request_key) ON DELETE RESTRICT
);

-- Authoritative single active attempt lock per change request (ADR 0011 §2).
CREATE UNIQUE INDEX IF NOT EXISTS verification_attempts_one_active_per_cr
  ON verification_attempts (organization_id, change_request_key)
  WHERE status IN ('pending', 'running');

CREATE TABLE IF NOT EXISTS mcp_delegated_grants (
  organization_id TEXT NOT NULL REFERENCES organizations(organization_id) ON DELETE RESTRICT,
  grant_id TEXT NOT NULL,
  repository_node_id TEXT NOT NULL,
  change_request_key TEXT NOT NULL CHECK (split_part(change_request_key, ':', 1) = organization_id),
  granted_by_user_id TEXT NOT NULL,
  oauth_client_id TEXT NOT NULL,
  token_id TEXT NOT NULL,
  allowed_keys_json TEXT NOT NULL,
  max_calls INTEGER NOT NULL CHECK (max_calls > 0),
  used_calls INTEGER NOT NULL DEFAULT 0 CHECK (used_calls >= 0 AND used_calls <= max_calls),
  idle_timeout_ms BIGINT NOT NULL DEFAULT 900000 CHECK (idle_timeout_ms > 0),
  expires_at_ms BIGINT NOT NULL,
  idle_expires_at_ms BIGINT NOT NULL,
  revoked_at_ms BIGINT,
  PRIMARY KEY (organization_id, grant_id),
  FOREIGN KEY (organization_id, change_request_key) REFERENCES change_requests(organization_id, change_request_key) ON DELETE RESTRICT
);

CREATE TABLE IF NOT EXISTS delivery_receipts (
  organization_id TEXT NOT NULL REFERENCES organizations(organization_id) ON DELETE RESTRICT,
  delivery_guid TEXT NOT NULL,
  comment_id BIGINT,
  source TEXT NOT NULL,
  received_at_ms BIGINT NOT NULL,
  PRIMARY KEY (organization_id, delivery_guid)
);

CREATE UNIQUE INDEX IF NOT EXISTS delivery_receipts_org_comment_unique
  ON delivery_receipts (organization_id, comment_id)
  WHERE comment_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS persisted_queue_ledger (
  organization_id TEXT NOT NULL REFERENCES organizations(organization_id) ON DELETE RESTRICT,
  queue_item_id TEXT NOT NULL,
  queue_name TEXT NOT NULL,
  change_request_key TEXT NOT NULL CHECK (split_part(change_request_key, ':', 1) = organization_id),
  status TEXT NOT NULL CHECK (status IN ('enqueued', 'completed', 'dead_lettered')),
  failure_error_tag TEXT,
  updated_at_ms BIGINT NOT NULL,
  PRIMARY KEY (organization_id, queue_item_id),
  FOREIGN KEY (organization_id, change_request_key) REFERENCES change_requests(organization_id, change_request_key) ON DELETE RESTRICT
);

CREATE TABLE IF NOT EXISTS organization_inbox_cursors (
  organization_id TEXT PRIMARY KEY REFERENCES organizations(organization_id) ON DELETE RESTRICT,
  inbox_version INTEGER NOT NULL DEFAULT 0 CHECK (inbox_version >= 0),
  updated_at_ms BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS inbox_events (
  organization_id TEXT NOT NULL REFERENCES organizations(organization_id) ON DELETE RESTRICT,
  inbox_version INTEGER NOT NULL CHECK (inbox_version > 0),
  repository_node_id TEXT NOT NULL,
  change_request_key TEXT NOT NULL CHECK (split_part(change_request_key, ':', 1) = organization_id),
  decision_version INTEGER NOT NULL CHECK (decision_version >= 0),
  attempt_generation INTEGER CHECK (attempt_generation IS NULL OR attempt_generation > 0),
  event_type TEXT NOT NULL CHECK (event_type IN ('decision_pending', 'decision_committed', 'attempt_started', 'attempt_finished')),
  emitted_at_ms BIGINT NOT NULL,
  PRIMARY KEY (organization_id, inbox_version),
  FOREIGN KEY (organization_id, change_request_key) REFERENCES change_requests(organization_id, change_request_key) ON DELETE RESTRICT
);

CREATE TABLE IF NOT EXISTS inbox_subscriber_revocations (
  organization_id TEXT NOT NULL REFERENCES organizations(organization_id) ON DELETE RESTRICT,
  actor_user_id TEXT NOT NULL,
  reason TEXT NOT NULL CHECK (reason IN ('session_expired', 'github_member_revoked', 'permission_ttl_expired')),
  revoked_at_ms BIGINT NOT NULL,
  PRIMARY KEY (organization_id, actor_user_id)
);

-- Enforce append-only authorization_receipts for least-privilege app role when present.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'patchplane_app') THEN
    REVOKE UPDATE, DELETE ON authorization_receipts FROM patchplane_app;
  END IF;
END
$$;

-- Mandatory ENABLE + FORCE ROW LEVEL SECURITY on every tenant-scoped table (S-13 / ADR 0011).
ALTER TABLE organizations ENABLE ROW LEVEL SECURITY;
ALTER TABLE organizations FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation_organizations ON organizations
  USING (organization_id = NULLIF(current_setting('app.current_org_id', true), ''))
  WITH CHECK (organization_id = NULLIF(current_setting('app.current_org_id', true), ''));

ALTER TABLE change_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE change_requests FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation_change_requests ON change_requests
  USING (organization_id = NULLIF(current_setting('app.current_org_id', true), ''))
  WITH CHECK (organization_id = NULLIF(current_setting('app.current_org_id', true), ''));

ALTER TABLE repository_permissions_cache ENABLE ROW LEVEL SECURITY;
ALTER TABLE repository_permissions_cache FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation_repository_permissions_cache ON repository_permissions_cache
  USING (organization_id = NULLIF(current_setting('app.current_org_id', true), ''))
  WITH CHECK (organization_id = NULLIF(current_setting('app.current_org_id', true), ''));

ALTER TABLE change_request_commands ENABLE ROW LEVEL SECURITY;
ALTER TABLE change_request_commands FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation_change_request_commands ON change_request_commands
  USING (organization_id = NULLIF(current_setting('app.current_org_id', true), ''))
  WITH CHECK (organization_id = NULLIF(current_setting('app.current_org_id', true), ''));

ALTER TABLE webauthn_credentials ENABLE ROW LEVEL SECURITY;
ALTER TABLE webauthn_credentials FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation_webauthn_credentials ON webauthn_credentials
  USING (organization_id = NULLIF(current_setting('app.current_org_id', true), ''))
  WITH CHECK (organization_id = NULLIF(current_setting('app.current_org_id', true), ''));

ALTER TABLE webauthn_challenges ENABLE ROW LEVEL SECURITY;
ALTER TABLE webauthn_challenges FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation_webauthn_challenges ON webauthn_challenges
  USING (organization_id = NULLIF(current_setting('app.current_org_id', true), ''))
  WITH CHECK (organization_id = NULLIF(current_setting('app.current_org_id', true), ''));

ALTER TABLE authorization_receipts ENABLE ROW LEVEL SECURITY;
ALTER TABLE authorization_receipts FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation_authorization_receipts ON authorization_receipts
  USING (organization_id = NULLIF(current_setting('app.current_org_id', true), ''))
  WITH CHECK (organization_id = NULLIF(current_setting('app.current_org_id', true), ''));

ALTER TABLE verification_attempts ENABLE ROW LEVEL SECURITY;
ALTER TABLE verification_attempts FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation_verification_attempts ON verification_attempts
  USING (organization_id = NULLIF(current_setting('app.current_org_id', true), ''))
  WITH CHECK (organization_id = NULLIF(current_setting('app.current_org_id', true), ''));

ALTER TABLE mcp_delegated_grants ENABLE ROW LEVEL SECURITY;
ALTER TABLE mcp_delegated_grants FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation_mcp_delegated_grants ON mcp_delegated_grants
  USING (organization_id = NULLIF(current_setting('app.current_org_id', true), ''))
  WITH CHECK (organization_id = NULLIF(current_setting('app.current_org_id', true), ''));

ALTER TABLE delivery_receipts ENABLE ROW LEVEL SECURITY;
ALTER TABLE delivery_receipts FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation_delivery_receipts ON delivery_receipts
  USING (organization_id = NULLIF(current_setting('app.current_org_id', true), ''))
  WITH CHECK (organization_id = NULLIF(current_setting('app.current_org_id', true), ''));

ALTER TABLE persisted_queue_ledger ENABLE ROW LEVEL SECURITY;
ALTER TABLE persisted_queue_ledger FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation_persisted_queue_ledger ON persisted_queue_ledger
  USING (organization_id = NULLIF(current_setting('app.current_org_id', true), ''))
  WITH CHECK (organization_id = NULLIF(current_setting('app.current_org_id', true), ''));

ALTER TABLE organization_inbox_cursors ENABLE ROW LEVEL SECURITY;
ALTER TABLE organization_inbox_cursors FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation_organization_inbox_cursors ON organization_inbox_cursors
  USING (organization_id = NULLIF(current_setting('app.current_org_id', true), ''))
  WITH CHECK (organization_id = NULLIF(current_setting('app.current_org_id', true), ''));

ALTER TABLE inbox_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE inbox_events FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation_inbox_events ON inbox_events
  USING (organization_id = NULLIF(current_setting('app.current_org_id', true), ''))
  WITH CHECK (organization_id = NULLIF(current_setting('app.current_org_id', true), ''));

ALTER TABLE inbox_subscriber_revocations ENABLE ROW LEVEL SECURITY;
ALTER TABLE inbox_subscriber_revocations FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation_inbox_subscriber_revocations ON inbox_subscriber_revocations
  USING (organization_id = NULLIF(current_setting('app.current_org_id', true), ''))
  WITH CHECK (organization_id = NULLIF(current_setting('app.current_org_id', true), ''));
