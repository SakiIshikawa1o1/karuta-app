import Stripe from "npm:stripe@18.5.0";
import {
  createPaymentServices,
  isEntrySession,
  recordEntrySession,
  requiredEnv,
} from "../_shared/stripe.ts";

Deno.serve(async (request) => {
  if (request.method !== "POST") return new Response(null, { status: 405 });
  const signature = request.headers.get("stripe-signature");
  if (!signature) return new Response("Missing Stripe signature", { status: 400 });

  try {
    const services = createPaymentServices();
    const secret = requiredEnv("STRIPE_WEBHOOK_SECRET");
    let event: Stripe.Event;
    try {
      event = await services.stripe.webhooks.constructEventAsync(
        await request.text(), signature, secret, undefined, Stripe.createSubtleCryptoProvider(),
      );
    } catch {
      return new Response("Invalid Stripe signature", { status: 400 });
    }

    if (event.livemode === services.livemode && !event.account &&
        ["checkout.session.completed", "checkout.session.expired"].includes(event.type)) {
      const session = event.data.object as Stripe.Checkout.Session;
      if (isEntrySession(session)) await recordEntrySession(services, session);
    }
    return new Response(null, { status: 204 });
  } catch (error) {
    console.error("Stripe entry webhook failed", error instanceof Error ? error.message : error);
    return new Response("Could not record Stripe event", { status: 500 });
  }
});
