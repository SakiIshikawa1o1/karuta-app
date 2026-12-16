import { supabase } from "./supabase";

export async function invokeStripePayments(body) {
  const { data, error } = await supabase.functions.invoke("stripe-payments", { body });
  if (error) {
    const response = error.context instanceof Response
      ? await error.context.json().catch(() => null)
      : null;
    throw new Error(response?.message || "Stripe に接続できませんでした。時間をおいてお試しください。");
  }
  return data;
}
