# Payment Hardening Operations

This document describes the operational safeguards required for idempotent payment processing.

## Reconcile Endpoint (Flag-Gated)

Endpoint: `POST /api/reconcile-payments`

Env flags:

- `RECONCILE_PAYMENTS_ENABLED=true`
- `RECONCILE_PAYMENTS_TOKEN=<secret>`

Request:

```json
{
  "paymentIds": ["PAYMENT_ID_1", "PAYMENT_ID_2"]
}
```

Headers:

- `Authorization: Bearer <RECONCILE_PAYMENTS_TOKEN>`

Behavior:

- Does not change checkout UX.
- Runs Supabase paid reconciliation for listed `paymentIds`.
- Returns per-payment result for incident response and manual recovery.
