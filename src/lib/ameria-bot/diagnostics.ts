import "server-only";

type Stage = "create" | "check" | "InitPayment" | "GetPaymentDetails" | "client_lookup" |
  "reserve" | "bind" | "lookup" | "mark_paid" | "process_paid_purchase" | "verify_credit";
type BankField = "ResponseCode" | "PaymentState" | "OrderStatus" | "OrderID" |
  "Currency" | "Amount" | "DepositedAmount" | "RefundedAmount";
export type Reason = "unauthorized" | "disabled" | "invalid_order" | "invalid_request" |
  "configuration" | "timeout" | "request_failed" | "http_error" | "invalid_response" |
  "init_rejected" | "invalid_payment_id" | "declined" | "refunded" | "canceled" |
  `missing_${BankField}` | "response_code" | "conflicting_codes" | "payment_state" |
  "order_status" | "order_id_mismatch" | "payment_id_mismatch" | "currency_mismatch" |
  "amount_mismatch" | "deposit_mismatch" | "refund_mismatch" | "inactive_or_missing" |
  "order_conflict" | "unbound" | "expired" | "not_found" | "missing_paid_at" |
  "inconsistent_order" | "rpc_rejected" | "not_processed" | "unexpected";

// No exceptions, request data, identifiers or free-form bank messages in logs.
export function report(stage: Stage, reason: Reason, code?: unknown) {
  const numeric = (typeof code === "string" || Number.isInteger(code)) && /^\d{1,4}$/.test(String(code));
  console.warn("ameria_payment", { stage, reason, ...(numeric && { response_code: String(code) }) });
  return null;
}

export class AmeriaFailure extends Error {
  constructor(readonly stage: Stage, readonly reason: Reason, readonly code?: unknown) {
    super(reason);
  }
}

export function reportFailure(stage: "create" | "check", error: unknown) {
  if (error instanceof AmeriaFailure) report(error.stage, error.reason, error.code);
  else report(stage, "unexpected");
}

export async function transport(stage: Stage, run: () => Promise<Response>) {
  try {
    return await run();
  } catch (error) {
    const timeout = error instanceof Error && ["TimeoutError", "AbortError"].includes(error.name);
    throw new AmeriaFailure(stage, timeout ? "timeout" : "request_failed");
  }
}
