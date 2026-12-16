import {
  appOrigin,
  createPaymentServices,
  type EntryPayment,
  isReady,
  isUuid,
  PaymentError,
  type PaymentServices,
  recordEntrySession,
} from "../_shared/stripe.ts";

async function organizerAction(
  services: PaymentServices,
  userId: string,
  tournamentId: string,
  action: string,
  origin: string,
) {
  const { stripe, db, livemode } = services;
  const [tournamentResult, rolesResult] = await Promise.all([
    db.from("tournaments").select("id, stripe_payments_enabled")
      .eq("id", tournamentId).eq("created_by", userId).maybeSingle(),
    db.from("user_roles").select("roles!inner(code)").eq("user_id", userId)
      .eq("is_active", true).in("roles.code", ["tournament_admin", "system_admin"]),
  ]);
  if (tournamentResult.error) throw tournamentResult.error;
  if (rolesResult.error) throw rolesResult.error;
  if (!tournamentResult.data || !rolesResult.data?.length) {
    throw new PaymentError("この大会の決済設定を利用できません。", 403);
  }

  const tournament = tournamentResult.data;
  const { data: connection, error } = await db.from("stripe_organizer_accounts")
    .select("stripe_account_id").eq("organizer_id", userId).eq("livemode", livemode).maybeSingle();
  if (error) throw error;
  let accountId = connection?.stripe_account_id;

  if (action === "onboard") {
    if (!accountId) {
      const account = await stripe.accounts.create({
        type: "express",
        country: "JP",
        capabilities: { card_payments: { requested: true }, transfers: { requested: true } },
      }, { idempotencyKey: `karuta-organizer-${userId}` });

      const { error: insertError } = await db.from("stripe_organizer_accounts")
        .insert({ organizer_id: userId, stripe_account_id: account.id, livemode });
      if (insertError) {
        const { data: existing, error: lookupError } = await db.from("stripe_organizer_accounts")
          .select("stripe_account_id").eq("organizer_id", userId).eq("livemode", livemode).single();
        if (lookupError || !existing) throw insertError;
        accountId = existing.stripe_account_id;
      } else {
        accountId = account.id;
      }
    }

    const returnUrl = new URL("/admin/tournament/edit", origin);
    returnUrl.searchParams.set("tournament", tournamentId);
    const refreshUrl = new URL(returnUrl);
    refreshUrl.searchParams.set("stripe", "refresh");
    const link = await stripe.accountLinks.create({
      account: accountId,
      type: "account_onboarding",
      refresh_url: refreshUrl.href,
      return_url: returnUrl.href,
    });
    return { url: link.url };
  }

  if (action === "dashboard") {
    if (!accountId) throw new PaymentError("Stripe アカウントを連携してください。");
    const link = await stripe.accounts.createLoginLink(accountId);
    return { url: link.url };
  }

  const ready = action !== "disable" && !!accountId && isReady(await stripe.accounts.retrieve(accountId));
  if (action === "status") {
    return { connected: !!accountId, ready, enabled: tournament.stripe_payments_enabled, livemode };
  }
  if (action === "enable" && !ready) {
    throw new PaymentError("Stripe で本人確認と受取口座の設定を完了してください。");
  }

  const { data, error: updateError } = await db.rpc("set_tournament_stripe_payments", {
    p_tournament_id: tournamentId,
    p_organizer: userId,
    p_livemode: livemode,
    p_enabled: action === "enable",
  });
  if (updateError?.code === "P0001") throw new PaymentError(updateError.message);
  if (updateError) throw updateError;
  return { enabled: data };
}

async function checkout(services: PaymentServices, userId: string, applicationId: string, origin: string) {
  const { stripe, db, livemode } = services;
  // An expired Stripe session can be replaced immediately after reconciliation.
  for (let pass = 0; pass < 2; pass += 1) {
    const { data, error } = await db.rpc("reserve_stripe_entry_payment", {
      p_application_id: applicationId,
      p_user_id: userId,
      p_livemode: livemode,
    });
    if (error?.code === "P0001") throw new PaymentError(error.message);
    if (error) throw error;

    const payment = data as EntryPayment;
    const statusUrl = new URL("/applications/status", origin);
    statusUrl.searchParams.set("application", applicationId);

    const session = payment.stripe_session_id
      ? await stripe.checkout.sessions.retrieve(payment.stripe_session_id)
      : await stripe.checkout.sessions.create({
        mode: "payment",
        payment_method_types: ["card"],
        client_reference_id: applicationId,
        success_url: `${statusUrl.href}&stripe=success`,
        cancel_url: `${statusUrl.href}&stripe=cancel`,
        line_items: [{
          price_data: {
            currency: "jpy",
            unit_amount: payment.amount,
            product_data: { name: payment.title },
          },
          quantity: 1,
        }],
        payment_intent_data: {
          transfer_data: { destination: payment.stripe_account_id, amount: payment.amount },
        },
        metadata: {
          purpose: "tournament_entry",
          attempt_id: payment.id,
          destination: payment.stripe_account_id,
        },
      }, { idempotencyKey: `karuta-entry-${payment.id}` });

    const state = await recordEntrySession(services, session);
    if (state === "paid" || session.status === "complete") return { status: state };
    if (state === "pending" && session.status === "open" && session.url) return { url: session.url };
  }
  throw new PaymentError("決済画面の準備ができませんでした。もう一度お試しください。");
}

async function expireCheckout(services: PaymentServices, userId: string, applicationId: string) {
  const { stripe, db, livemode } = services;
  const { data: application, error: applicationError } = await db.from("applications")
    .select("id").eq("id", applicationId).eq("user_id", userId).maybeSingle();
  if (applicationError) throw applicationError;
  if (!application) throw new PaymentError("申込情報が見つかりません。", 404);

  const { data: payment, error } = await db.from("stripe_entry_payments")
    .select("stripe_session_id, state, livemode")
    .eq("application_id", application.id).neq("state", "expired").maybeSingle();
  if (error) throw error;
  if (payment?.state === "paid") return { status: "paid" };
  if (!payment?.stripe_session_id) return { status: "expired" };
  if (payment.livemode !== livemode) throw new PaymentError("決済モードを確認してください。");

  const sessionId = payment.stripe_session_id;
  let session = await stripe.checkout.sessions.retrieve(sessionId);
  if (session.status === "open") {
    try {
      session = await stripe.checkout.sessions.expire(sessionId);
    } catch (expireError) {
      // Stripe may finish the payment while the expiration request is in flight.
      session = await stripe.checkout.sessions.retrieve(sessionId);
      if (session.status === "open") throw expireError;
    }
  }

  const state = await recordEntrySession(services, session);
  if (state === "pending") {
    throw new PaymentError("キャッシュレス決済を確認中です。時間をおいて申込状況を確認してください。");
  }
  return { status: state };
}

Deno.serve(async (request) => {
  let headers: Record<string, string> = {};
  try {
    const origin = appOrigin();
    const requestOrigin = request.headers.get("origin");
    if (requestOrigin && requestOrigin !== origin) {
      return Response.json({ message: "許可されていないアクセスです。" }, { status: 403 });
    }
    headers = {
      "Access-Control-Allow-Origin": origin,
      "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
      "Access-Control-Allow-Methods": "POST, OPTIONS",
      "Cache-Control": "no-store",
    };
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers });
    if (request.method !== "POST") return new Response(null, { status: 405, headers });

    const bearer = request.headers.get("authorization")?.match(/^Bearer (\S+)$/i)?.[1];
    if (!bearer) throw new PaymentError("もう一度ログインしてください。", 401);

    const services = createPaymentServices();
    const { data: { user }, error } = await services.db.auth.getUser(bearer);
    if (error || !user) throw new PaymentError("もう一度ログインしてください。", 401);

    const body = await request.json().catch(() => null);
    if (body?.action === "checkout" && isUuid(body.applicationId)) {
      return Response.json(await checkout(services, user.id, body.applicationId, origin), { headers });
    }
    if (body?.action === "expire_checkout" && isUuid(body.applicationId)) {
      return Response.json(await expireCheckout(services, user.id, body.applicationId), { headers });
    }
    if (isUuid(body?.tournamentId) && ["status", "onboard", "dashboard", "enable", "disable"].includes(body.action)) {
      return Response.json(await organizerAction(services, user.id, body.tournamentId, body.action, origin), { headers });
    }
    throw new PaymentError("決済リクエストが正しくありません。", 400);
  } catch (error) {
    if (error instanceof PaymentError) {
      return Response.json({ message: error.message }, { status: error.status, headers });
    }
    console.error("Stripe payment request failed", error instanceof Error ? error.name : error);
    return Response.json({ message: "Stripe 決済を利用できません。時間をおいてお試しください。" }, { status: 502, headers });
  }
});
