import { response, signedBody } from "@/lib/ameria-bot/auth";
import { report, reportFailure } from "@/lib/ameria-bot/diagnostics";
import { parseOrder, pilot } from "@/lib/ameria-bot/order";
import { createOrder } from "@/lib/ameria-bot/purchases";

export async function POST(request: Request) {
  try {
    const body = await signedBody(request, "create");
    if (!body) {
      report("create", "unauthorized");
      return response(401, { error: "unauthorized" });
    }
    if (body.tgId !== pilot || process.env.AMERIA_TEST_TG_ID !== String(pilot)) {
      report("create", "disabled");
      return response(403, { error: "disabled" });
    }
    const order = parseOrder(body);
    if (!order) {
      report("create", "invalid_order");
      return response(400, { error: "invalid_order" });
    }
    const result = await createOrder(order);
    return result ? response(200, result) : response(409, { error: "order_unavailable" });
  } catch (error) {
    reportFailure("create", error);
    return response(503, { error: "order_unavailable" });
  }
}
