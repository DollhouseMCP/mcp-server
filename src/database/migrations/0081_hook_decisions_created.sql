-- Deployment-wide Approvals snapshots and cleanup have no leading user_id.
CREATE INDEX "hook_decisions_created_idx" ON "hook_decisions" (created_at);
