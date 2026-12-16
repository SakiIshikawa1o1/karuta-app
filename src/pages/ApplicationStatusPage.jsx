import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { supabase } from "../lib/supabase";
import { useAuth } from "../contexts/AuthContext";
import SiteFooter from "../components/SiteFooter";
import { invokeStripePayments } from "../lib/stripePayments";
import { getClassEntryFee, formatYen } from "../utils/classEntryFees";

import {
  APPLICATION_STATUS_CLASS as STATUS_CLASS,
  APPLICATION_STATUS_LABEL as STATUS_LABEL,
  normalizeApplicationStatus,
} from "../utils/applicationStatuses";

const STATUS_TABS = [
  {
    key: "all",
    label: "すべて",
    statuses: [
      "applied",
      "lottery",
      "rejected",
      "payment_pending",
      "payment_confirming",
      "confirmed",
    ],
  },
  {
    key: "applying",
    label: "申し込み中",
    statuses: ["applied"],
  },
  {
    key: "lottery",
    label: "抽選",
    statuses: ["lottery", "rejected"],
  },
  {
    key: "payment",
    label: "支払い",
    statuses: ["payment_pending", "payment_confirming"],
  },
  {
    key: "confirmed",
    label: "確定",
    statuses: ["confirmed"],
  },
];

function formatDate(dateString) {
  if (!dateString) return "日程未定";

  const [year, month, day] = dateString.split("-").map(Number);
  const date = new Date(year, month - 1, day);
  const weekdays = ["日", "月", "火", "水", "木", "金", "土"];

  return `${year}/${String(month).padStart(2, "0")}/${String(day).padStart(
    2,
    "0"
  )}（${weekdays[date.getDay()]}）`;
}

function formatLastUpdated(date) {
  if (!date) return "未取得";

  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  const hour = String(date.getHours()).padStart(2, "0");
  const minute = String(date.getMinutes()).padStart(2, "0");

  return `${year}/${month}/${day} ${hour}:${minute}`;
}

function isApplicationDeadlineClosed(application) {
  const value = application?.tournaments?.application_deadline;
  if (!value) return false;

  const deadline = new Date(value);
  return !Number.isNaN(deadline.getTime()) && deadline <= new Date();
}

export default function ApplicationStatusPage() {
  const navigate = useNavigate();
  const { user, loading: authLoading } = useAuth();
  const userId = user?.id;
  const [searchParams] = useSearchParams();
  const paymentReturn = searchParams.get("stripe");
  const returnedApplicationId = searchParams.get("application");
  const paymentDialog = useRef(null);
  const [paymentApplication, setPaymentApplication] = useState(null);
  const [paymentAction, setPaymentAction] = useState(null);
  const [paymentError, setPaymentError] = useState("");
  const [paymentMessage, setPaymentMessage] = useState("");

  const [applications, setApplications] = useState([]);
  const [loading, setLoading] = useState(true);
  const [message, setMessage] = useState("");
  const [activeTab, setActiveTab] = useState("all");
  const [searchText, setSearchText] = useState("");
  const [lastUpdated, setLastUpdated] = useState(null);
  const [classLevels, setClassLevels] = useState([]);
  const [danRanks, setDanRanks] = useState([]);

  const fetchApplications = useCallback(() => {
    if (!userId) return;

    return Promise.all([
      supabase
        .from("applications")
        .select(`
          id,
          status,
          applied_at,
          applicant_name,
          tournament_title,
          class_level_id,
          dan_rank_id,
          tournaments (
            id,
            title,
            event_date,
            application_deadline,
            stripe_payments_enabled,
            venue
          )
        `)
        .eq("user_id", userId)
        .neq("status", "cancelled")
        .neq("status", "rejected_acknowledged")
        .order("applied_at", { ascending: false }),
      supabase
        .from("class_levels")
        .select("id, code, name, sort_order")
        .order("sort_order", { ascending: true }),
      supabase
        .from("dan_ranks")
        .select("id, name, sort_order")
        .order("sort_order", { ascending: true }),
    ]).then(([applicationsResult, classLevelsResult, danRanksResult]) => {
      setLoading(false);

      if (applicationsResult.error) {
        setMessage(`申し込み状況の取得に失敗しました：${applicationsResult.error.message}`);
        return;
      }

      setMessage("");
      if (!classLevelsResult.error) setClassLevels(classLevelsResult.data ?? []);
      if (!danRanksResult.error) setDanRanks(danRanksResult.data ?? []);

      const sortedData = [...(applicationsResult.data ?? [])].sort((a, b) => {
        const dateA = a.tournaments?.event_date ?? "";
        const dateB = b.tournaments?.event_date ?? "";
        return dateA.localeCompare(dateB);
      });

      setApplications(
        sortedData.map((app) => ({
          ...app,
          status: normalizeApplicationStatus(app.status),
        }))
      );
      setLastUpdated(new Date());
    });
  }, [userId]);

  useEffect(() => {
    if (authLoading) return;
    fetchApplications();
  }, [authLoading, fetchApplications]);

  const returnedApplicationStatus = applications.find(
    (app) => app.id === returnedApplicationId,
  )?.status;

  useEffect(() => {
    if (paymentReturn !== "success" ||
        returnedApplicationStatus !== "payment_pending") return;

    let count = 0;
    const timer = window.setInterval(() => {
      count += 1;
      fetchApplications();
      if (count === 6) window.clearInterval(timer);
    }, 2500);
    return () => window.clearInterval(timer);
  }, [fetchApplications, paymentReturn, returnedApplicationStatus]);

  const openPaymentDialog = (event, application) => {
    event.stopPropagation();
    setPaymentApplication(application);
    setPaymentError("");
    setPaymentMessage("");
    paymentDialog.current.showModal();
  };

  const saveStatus = (applicationId, status) =>
    supabase
      .from("applications")
      .update({ status, updated_by: userId })
      .eq("id", applicationId)
      .eq("user_id", userId)
      .select("id")
      .single()
      .throwOnError();

  const startPayment = async () => {
    setPaymentAction("checkout");
    setPaymentError("");
    try {
      const result = await invokeStripePayments({
        action: "checkout",
        applicationId: paymentApplication.id,
      });
      if (result.url) {
        window.location.assign(result.url);
        return;
      }
      paymentDialog.current.close();
      setPaymentMessage(result.status === "paid"
        ? "参加費のお支払いを確認しました。"
        : "参加費のお支払い結果を確認中です。");
      await fetchApplications();
    } catch (error) {
      setPaymentError(error.message);
    } finally {
      setPaymentAction(null);
    }
  };

  const reportManualPayment = async () => {
    const { id: applicationId } = paymentApplication;
    setPaymentAction("manual");
    setPaymentError("");
    try {
      try {
        await saveStatus(applicationId, "payment_confirming");
      } catch (error) {
        if (error.code !== "PT409") throw error;
        const result = await invokeStripePayments({ action: "expire_checkout", applicationId });
        if (result.status === "paid") {
          paymentDialog.current.close();
          setPaymentMessage("キャッシュレス決済のお支払いを確認しました。");
          await fetchApplications();
          return;
        }
        await saveStatus(applicationId, "payment_confirming");
      }
      setApplications((prev) => prev.map((app) =>
        app.id === applicationId ? { ...app, status: "payment_confirming" } : app
      ));
      paymentDialog.current.close();
      setPaymentMessage("主催者に入金確認を依頼しました。");
    } catch (error) {
      setPaymentError(error.message);
    } finally {
      setPaymentAction(null);
    }
  };

  const tabCounts = useMemo(() => {
    return STATUS_TABS.reduce((acc, tab) => {
      acc[tab.key] = applications.filter((app) =>
        tab.statuses.includes(app.status)
      ).length;
      return acc;
    }, {});
  }, [applications]);

  const filteredApplications = useMemo(() => {
    const activeTabConfig = STATUS_TABS.find((tab) => tab.key === activeTab);
    const activeStatuses = activeTabConfig?.statuses ?? [];

    return applications.filter((app) => {
      const title = app.tournaments?.title ?? "";
      const snapshotTitle = app.tournament_title ?? "";
      const venue = app.tournaments?.venue ?? "";

      const matchesTab = activeStatuses.includes(app.status);

      const matchesSearch =
        searchText.trim() === "" ||
        title.toLowerCase().includes(searchText.toLowerCase()) ||
        snapshotTitle.toLowerCase().includes(searchText.toLowerCase()) ||
        venue.toLowerCase().includes(searchText.toLowerCase());

      return matchesTab && matchesSearch;
    });
  }, [applications, activeTab, searchText]);

  const updateApplicationStatus = async (event, application, nextStatus) => {
    event.stopPropagation();

    if (nextStatus === "cancelled" && isApplicationDeadlineClosed(application)) {
      setMessage("申込受付終了後はキャンセルできません。");
      return;
    }

    const statusText = STATUS_LABEL[nextStatus] ?? nextStatus;

    const ok = window.confirm(
      `「${application.tournaments?.title}」のステータスを「${statusText}」に変更しますか？`
    );

    if (!ok) return;

    setPaymentMessage("");
    try {
      await saveStatus(application.id, nextStatus);
    } catch (error) {
      setMessage(`ステータス変更に失敗しました：${error.message}`);
      return;
    }

    if (nextStatus === "cancelled" || nextStatus === "rejected_acknowledged") {
      setApplications((prev) =>
        prev.filter((item) => item.id !== application.id)
      );
      setMessage(
        nextStatus === "cancelled"
          ? "申し込みをキャンセルしました。"
          : "落選結果を確認済みにしました。"
      );
      return;
    }

    setApplications((prev) =>
      prev.map((item) =>
        item.id === application.id ? { ...item, status: nextStatus } : item
      )
    );

    setMessage(`ステータスを「${statusText}」に変更しました。`);
  };

  const goToDetail = (tournamentId) => {
    if (!tournamentId) return;
    navigate(`/tournaments/${tournamentId}`);
  };

  const checkoutFee = getClassEntryFee(
    classLevels.find((grade) => grade.id === paymentApplication?.class_level_id)?.code,
  );
  const stripeEnabled = paymentApplication?.tournaments?.stripe_payments_enabled === true;

  return (
    <div className="application-status-page">
      <section className="application-status-hero">
        <div className="application-status-hero-copy">
          <p>APPLICATION STATUS</p>
          <h1>申込状況</h1>
          <span>お申し込みいただいた大会の状況を確認できます。</span>
        </div>
      </section>

      <section className="application-status-tabs">
        {STATUS_TABS.map((tab) => (
          <button
            key={tab.key}
            type="button"
            className={activeTab === tab.key ? "active" : ""}
            onClick={() => setActiveTab(tab.key)}
          >
            <span>{tab.label}</span>
            <strong>{tabCounts[tab.key] ?? 0}</strong>
          </button>
        ))}
      </section>

      <section className="as-search-area">
        <div className="as-search-box">
          <span className="as-search-icon" aria-hidden="true">
            ⌕
          </span>

          <input
            type="text"
            value={searchText}
            onChange={(event) => setSearchText(event.target.value)}
            placeholder="大会名・会場名で検索"
            aria-label="大会名・会場名で検索"
          />

          {searchText && (
            <button
              type="button"
              className="as-search-clear"
              onClick={() => setSearchText("")}
            >
              クリア
            </button>
          )}
        </div>

        <div className="as-search-sub">
          <span>表示中：{filteredApplications.length}件</span>
          {searchText && <span>検索中：{searchText}</span>}
        </div>
      </section>

      {message && <p className="application-status-message">{message}</p>}
      {(paymentMessage || (paymentReturn && returnedApplicationStatus)) && (
        <p className="application-status-message" role="status">
          {paymentMessage || (returnedApplicationStatus === "confirmed"
            ? "参加費のお支払いを確認しました。"
            : paymentReturn === "success"
              ? "お支払い結果を確認中です。反映されない場合は画面下部の「更新」を押してください。"
              : "決済画面から戻りました。「入金済みにする」から支払い方法を選べます。")}
        </p>
      )}

      {loading || authLoading ? (
        <div className="application-status-empty">読み込み中...</div>
      ) : applications.length === 0 ? (
        <div className="application-status-empty">
          現在、申し込み中の大会はありません。
        </div>
      ) : filteredApplications.length === 0 ? (
        <div className="application-status-empty">
          条件に一致する大会はありません。
        </div>
      ) : (
        <section className="application-status-list">
          {filteredApplications.map((app) => {
            const tournament = app.tournaments;
            const appStatus = app.status;
            const statusClass = STATUS_CLASS[appStatus] ?? "";
            const isCancellationClosed = isApplicationDeadlineClosed(app);
            const classLevelName =
              classLevels.find((item) => item.id === app.class_level_id)?.name ||
              "";
            const danRankName =
              danRanks.find((item) => item.id === app.dan_rank_id)?.name || "";

            return (
              <article
                key={app.id}
                className="application-status-card"
                onClick={() => goToDetail(tournament?.id)}
              >
                <div className="application-status-card-main">
                  <div className="application-status-status-row">
                    <span className={`application-status-pill ${statusClass}`}>
                      {STATUS_LABEL[appStatus] || appStatus}
                    </span>
                  </div>

                  <h2>{tournament?.title ?? app.tournament_title ?? "大会名未設定"}</h2>

                  <div className="application-status-date-block">
                    <span className="application-status-date-label">
                      開催日
                    </span>
                    <span className="application-status-date-value">
                      {formatDate(tournament?.event_date)}
                    </span>
                  </div>

                  <div className="application-status-date-block">
                    <span className="application-status-date-label">
                      申込日時
                    </span>
                    <span className="application-status-date-value">
                      {formatLastUpdated(
                        app.applied_at ? new Date(app.applied_at) : null
                      )}
                    </span>
                  </div>

                  {(classLevelName || danRankName) && (
                    <div className="application-status-date-block">
                      <span className="application-status-date-label">
                        級・段位
                      </span>
                      <span className="application-status-date-value">
                        {[classLevelName, danRankName].filter(Boolean).join(" / ")}
                      </span>
                    </div>
                  )}
                </div>

                <div className="application-status-card-side">
                  {app.status === "applied" && (
                    <button
                      type="button"
                      className="application-status-action-button cancel"
                      onClick={(event) =>
                        updateApplicationStatus(event, app, "cancelled")
                      }
                    >
                      キャンセル
                    </button>
                  )}

                  {app.status === "rejected" && (
                    <button
                      type="button"
                      className="application-status-action-button cancel"
                      disabled={isCancellationClosed}
                      onClick={(event) =>
                        updateApplicationStatus(
                          event,
                          app,
                          "rejected_acknowledged"
                        )
                      }
                    >
                      確認
                    </button>
                  )}

                  {appStatus === "payment_pending" && (
                    <button
                      type="button"
                      className="application-status-action-button paid"
                      aria-haspopup="dialog"
                      onClick={(event) => openPaymentDialog(event, app)}
                    >
                      入金済みにする
                    </button>
                  )}

                  {appStatus === "payment_confirming" && (
                    <button
                      type="button"
                      className="application-status-action-button back-unpaid"
                      onClick={(event) =>
                        updateApplicationStatus(event, app, "payment_pending")
                      }
                    >
                      未入金に戻す
                    </button>
                  )}

                  <span className="application-status-chevron">›</span>
                </div>
              </article>
            );
          })}
        </section>
      )}

      <dialog
        ref={paymentDialog}
        className="application-payment-dialog"
        aria-labelledby="application-payment-heading"
        onCancel={(event) => { if (paymentAction) event.preventDefault(); }}
        onClose={() => setPaymentApplication(null)}
      >
        <h2 id="application-payment-heading">参加費の支払い方法</h2>
        <p>{paymentApplication?.tournaments?.title ?? paymentApplication?.tournament_title}</p>
        <div className="application-payment-options">
          <button
            type="button"
            className="secondary-button"
            disabled={paymentAction !== null}
            onClick={reportManualPayment}
          >
            振り込み・手渡し済み
          </button>
          <p>主催者に入金確認を依頼します。</p>
          <button
            type="button"
            className="primary-button"
            disabled={paymentAction !== null || !stripeEnabled || checkoutFee === null}
            aria-describedby="application-payment-checkout-note"
            onClick={startPayment}
          >
            キャッシュレス決済に進む
          </button>
          <p id="application-payment-checkout-note">
            {!stripeEnabled ? "この大会はキャッシュレス決済の準備中です。"
              : checkoutFee === null ? "参加費は大会主催者にご確認ください。"
              : `Stripe で ${formatYen(checkoutFee)} を支払います。`}
          </p>
        </div>
        {paymentAction && (
          <p role="status">{paymentAction === "checkout" ? "決済画面を準備中…" : "入金確認を依頼中…"}</p>
        )}
        {paymentError && <p className="error-text" role="alert">{paymentError}</p>}
        <button
          type="button"
          className="secondary-button application-payment-close"
          disabled={paymentAction !== null}
          onClick={() => paymentDialog.current.close()}
        >
          閉じる
        </button>
      </dialog>

      <div className="application-status-footer-note">
        <span>申込状況の反映には時間がかかる場合があります。</span>
        <button type="button" onClick={() => {
          setLoading(true);
          fetchApplications();
        }}>
          更新：{formatLastUpdated(lastUpdated)} ↻
        </button>
      </div>

      <SiteFooter />
    </div>
  );
}
