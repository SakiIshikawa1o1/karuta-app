export const APPLICATION_STATUS_LABEL = {
  applied: "申込済み",
  lottery: "抽選中",
  payment_pending: "当選・未入金",
  rejected: "落選",
  rejected_acknowledged: "落選確認済み",
  payment_confirming: "入金確認中",
  confirmed: "参加確定",
  cancelled: "キャンセル済み",
};

export const APPLICATION_STATUS_CLASS = {
  applied: "status-applied",
  lottery: "status-lottery",
  payment_pending: "status-selected",
  rejected: "status-not-selected",
  rejected_acknowledged: "status-not-selected",
  payment_confirming: "status-payment-checking",
  confirmed: "status-payment-confirmed",
  cancelled: "status-cancelled",
};

export function normalizeApplicationStatus(status) {
  if (status === "selected") return "payment_pending";
  if (status === "payment_confirmed") return "confirmed";
  return status;
}
