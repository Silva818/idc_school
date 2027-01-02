import "server-only";
import { createHmac, timingSafeEqual } from "node:crypto";

// Warm-instance replay filter. Cross-instance safety comes from the purchase PK
// on create and the guarded transition + process_paid_purchase on check.
const seen = new Map<string, number>();
const windowMs = 60_000;

export async function signedBody(request: Request, operation: "create" | "check") {
  const secret = process.env.AMERIA_BOT_SIGNING_SECRET;
  const timestamp = request.headers.get("x-ameria-time") ?? "";
  const nonce = request.headers.get("x-ameria-nonce") ?? "";
  const signature = request.headers.get("x-ameria-signature") ?? "";
  const path = `/api/internal/ameria/${operation}`;
  const now = Date.now();
  if (!secret || Buffer.byteLength(secret) < 32 || request.method !== "POST" ||
      new URL(request.url).pathname !== path ||
      request.headers.get("content-type") !== "application/json" ||
      !/^\d{13}$/.test(timestamp) || Math.abs(now - Number(timestamp)) > windowMs ||
      !/^[0-9a-f]{32}$/.test(nonce) || !/^[0-9a-f]{64}$/.test(signature) ||
      !request.body || Number(request.headers.get("content-length")) > 4096) return null;

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > 4096) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const raw = Buffer.concat(chunks);
  const expected = createHmac("sha256", secret)
    .update(`POST\n${path}\n${timestamp}\n${nonce}\n`).update(raw).digest();
  if (!timingSafeEqual(expected, Buffer.from(signature, "hex"))) return null;
  for (const [key, expires] of seen) if (expires < now) seen.delete(key);
  if (seen.has(nonce) || seen.size >= 1024) return null;
  seen.set(nonce, Number(timestamp) + windowMs);
  const data: unknown = JSON.parse(raw.toString("utf8"));
  return data && typeof data === "object" && !Array.isArray(data)
    ? data as Record<string, unknown> : null;
}

export function response(status: number, body: object) {
  return Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
}
