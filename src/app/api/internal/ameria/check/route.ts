import { response, signedBody } from "@/lib/ameria-bot/auth";
import { report, reportFailure } from "@/lib/ameria-bot/diagnostics";
import { pilot } from "@/lib/ameria-bot/order";
import { checkOrder } from "@/lib/ameria-bot/purchases";
import { normalizeId } from "@/lib/ameria-bot/vpos";

export async function POST(request: Request) {
  try {
    const body = await signedBody(request, "check");
    if (!body) {
      report("check", "unauthorized");
      return response(401, { error: "unauthorized" });
    }
    // Disabling new links must not abandon an already issued payment.
    const id = normalizeId(body.paymentId);
    if (!id || body.tgId !== pilot || Object.keys(body).length !== 2) {
      report("check", "invalid_request");
      return response(400, { status: "invalid" });
    }
    return response(200, { status: await checkOrder(id) });
  } catch (error) {
    reportFailure("check", error);
    return response(503, { status: "unverified" });
  }
}
