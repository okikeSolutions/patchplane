export const AUTHORITY_MIGRATION_PATH =
  'packages/plugins/src/postgres/migrations/0001_authority_and_rls.sql'

export const VERIFIER_LEDGER_MIGRATION_PATH =
  'packages/plugins/src/postgres/migrations/0002_verifier_and_budget.sql'

export const EXECUTION_STORES_MIGRATION_PATH =
  'packages/plugins/src/postgres/migrations/0003_sandboxes_metering_device_verification.sql'

export const MIGRATION_PATHS: ReadonlyArray<string> = [
  AUTHORITY_MIGRATION_PATH,
  VERIFIER_LEDGER_MIGRATION_PATH,
  EXECUTION_STORES_MIGRATION_PATH,
]

/**
 * Exhaustive list of tenant-scoped PostgreSQL tables across all migrations.
 * Mechanically verified by `tests/architecture/architecture-boundaries.test.ts`
 * to require `ENABLE ROW LEVEL SECURITY`, `FORCE ROW LEVEL SECURITY`, and a
 * per-table `CREATE POLICY ... NULLIF(current_setting('app.current_org_id', true), '')`.
 */
export const TENANT_SCOPED_TABLES: ReadonlyArray<string> = [
  'organizations',
  'change_requests',
  'repository_permissions_cache',
  'change_request_commands',
  'webauthn_credentials',
  'webauthn_challenges',
  'authorization_receipts',
  'verification_attempts',
  'mcp_delegated_grants',
  'delivery_receipts',
  'persisted_queue_ledger',
  'organization_inbox_cursors',
  'inbox_events',
  'inbox_subscriber_revocations',
  'derived_check_sets',
  'derived_check_challenges',
  'change_request_budgets',
  'org_budget_ledgers',
  'budget_reservations',
  'patch_reports',
  'report_artifacts',
  'forge_publications',
  'sandbox_quarantine_records',
  'metering_virtual_keys',
  'mcp_stop_rate_limits',
  'device_verification_dispatches',
  'device_redemption_nonces',
]
