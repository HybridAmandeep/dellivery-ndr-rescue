# Database Schema

Schema migrations live in [migrations/0001_init.sql](../migrations/0001_init.sql) and [migrations/0002_spec_extensions.sql](../migrations/0002_spec_extensions.sql).

```mermaid
erDiagram
  tenants ||--o{ shipments : isolates
  shipments ||--o| conversations : tracks
  conversations ||--o{ messages : contains
  shipments ||--o{ tms_writes : outbox
  shipments ||--o{ timeline_events : audits
  shipments ||--o{ action_tokens : secures
  shipments ||--o{ payment_records : records
  tenants ||--o{ audit_logs : logs

  tenants {
    text tenant_id PK
    text name
    text tms_api_key_hash
    text tms_api_key_enc
    int is_eval
  }
  shipments {
    text id PK
    text tenant_id
    text ndr_id
    text awb
    text brand
    text reason_code
    text status
    text tms_status
    text scheduled_date
    text scheduled_slot
  }
  conversations {
    text id PK
    text tenant_id
    text shipment_id
    text awb
    text detected_language
    text manual_language
    text state
    int bot_paused
    int opted_out
    real ai_cost_inr
  }
  messages {
    text id PK
    text conversation_id
    text sender
    text text
    text language
  }
  tms_writes {
    text id PK
    text shipment_id
    text action_type
    text payload_json
    text idempotency_key UK
    text status
    int attempts
  }
  timeline_events {
    text id PK
    text shipment_id
    text event_type
    text actor
    text summary
  }
  action_tokens {
    text token_hash PK
    text shipment_id
    text purpose
    text expires_at
    text used_at
  }
  payment_records {
    text id PK
    text shipment_id
    real amount_inr
    text status
    int is_simulated
  }
  audit_logs {
    text id PK
    text tenant_id
    text actor
    text action
    text target_id
  }
  brand_settings {
    text brand PK
    text tone
    text allowed_languages_json
    text allowed_actions_json
    real max_ai_cost_inr
    int reminder_delay_minutes
  }
  rate_limits {
    text key_hash PK
    int window_start_ms
    int request_count
    int blocked_until_ms
  }
  ops_sessions {
    text token_hash PK
    text username
    text expires_at
  }
```

## Key Integrity Guarantees
- `UNIQUE(tenant_id, ndr_id)` prevents duplicate NDR ingestion across webhooks and polling.
- `tms_writes.idempotency_key UNIQUE` prevents duplicate outbound TMS writes across retries and restarts.
- `action_tokens.token_hash` stores only SHA-256 hashes (raw token never persisted).
- All operational queries filter by `tenant_id`.
