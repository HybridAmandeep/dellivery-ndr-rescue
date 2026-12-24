-- Apply after deploying the Worker that registers evaluator tenants only after initialization.
DELETE FROM tenants
WHERE is_eval = 1
  AND NOT EXISTS (
    SELECT 1 FROM conversations WHERE conversations.tenant_id = tenants.tenant_id
  );
