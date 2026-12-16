import Stripe from "npm:stripe@18.5.0";
import { createClient } from "npm:@supabase/supabase-js@2.104.1";

export class PaymentError extends Error {
  constructor(message: string, public status = 409) {
    super(message);
  }
}

export function requiredEnv(name: string) {
  const value = Deno.env.get(name);
  if (!value) throw new Error(`Missing environment variable: ${name}`);
  return value;
}

export function createPaymentServices() {
  const key = requiredEnv("STRIPE_SECRET_KEY");
  if (!/^(?:sk|rk)_(?:test|live)_/.test(key)) throw new Error("Invalid Stripe key mode");

  return {
    stripe: new Stripe(key, {
      httpClient: Stripe.createFetchHttpClient(),
      timeout: 10_000,
      maxNetworkRetries: 2,
    }),
    db: createClient(requiredEnv("SUPABASE_URL"), requiredEnv("SUPABASE_SERVICE_ROLE_KEY"), {
      auth: { persistSession: false, autoRefreshToken: false },
    }),
    livemode: /^(?:sk|rk)_live_/.test(key),
  };
}

export type PaymentServices = ReturnType<typeof createPaymentServices>;

export type EntryPayment = {
  id: string;
  application_id: string;
  stripe_account_id: string;
  amount: number;
  title: string;
  stripe_session_id: string | null;
};

export function appOrigin() {
  const url = new URL(requiredEnv("STRIPE_APP_URL"));
  if (url.protocol !== "https:" && !(url.protocol === "http:" && url.hostname === "localhost")) {
    throw new Error("STRIPE_APP_URL must use HTTPS or localhost");
  }
  return url.origin;
}

export function isReady(account: Stripe.Account) {
  return account.charges_enabled && account.payouts_enabled &&
    account.capabilities?.transfers === "active";
}

export function isUuid(value: unknown): value is string {
  return typeof value === "string" &&
    /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value);
}

export function isEntrySession(session: Stripe.Checkout.Session) {
  return session.metadata?.purpose === "tournament_entry";
}

export async function recordEntrySession(services: PaymentServices, session: Stripe.Checkout.Session) {
  const metadata = session.metadata;
  if (!isEntrySession(session) || !isUuid(metadata?.attempt_id) ||
      !isUuid(session.client_reference_id) || session.mode !== "payment" ||
      session.livemode !== services.livemode) {
    throw new Error("Invalid Stripe entry Checkout session");
  }

  const state = session.status === "expired" ? "expired"
    : session.status === "complete" && session.payment_status === "paid" ? "paid"
    : "pending";

  const intent = session.payment_intent;
  const intentId = typeof intent === "string" ? intent : intent?.id;
  let destination: string | undefined = metadata.destination;
  if (state === "paid") {
    if (!intentId) throw new Error("Paid Checkout session is missing a PaymentIntent");
    const payment = typeof intent === "string" || !intent
      ? await services.stripe.paymentIntents.retrieve(intentId)
      : intent;
    const account = payment.transfer_data?.destination;
    destination = typeof account === "string" ? account : account?.id;
    if (!destination || payment.status !== "succeeded" ||
        payment.amount_received !== session.amount_total || payment.currency !== session.currency ||
        payment.transfer_data?.amount !== session.amount_total) {
      throw new Error("Unexpected Stripe PaymentIntent for entry payment");
    }
  }

  const { data, error } = await services.db.rpc("record_stripe_entry_session", {
    p_attempt_id: metadata.attempt_id,
    p_application_id: session.client_reference_id,
    p_session_id: session.id,
    p_account_id: destination ?? null,
    p_amount: session.amount_total,
    p_currency: session.currency,
    p_livemode: session.livemode,
    p_state: state,
    p_intent_id: intentId ?? null,
  });
  if (error) throw error;
  return data as "paid" | "expired" | "pending";
}
