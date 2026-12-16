import { useEffect, useState } from "react";
import { invokeStripePayments } from "../lib/stripePayments";

export default function TournamentStripeSettings({ tournament }) {
  const [settings, setSettings] = useState(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");

  useEffect(() => {
    let active = true;
    invokeStripePayments({ action: "status", tournamentId: tournament.id }).then(
      (result) => { if (active) setSettings(result); },
      (error) => { if (active) setMessage(error.message); },
    );
    return () => { active = false; };
  }, [tournament.id]);

  const runAction = async (action) => {
    setBusy(true);
    setMessage("");
    try {
      const result = await invokeStripePayments({ action, tournamentId: tournament.id });
      if (result.url) {
        window.location.assign(result.url);
        return;
      }
      setSettings((current) => ({ ...current, enabled: result.enabled }));
    } catch (error) {
      setMessage(error.message);
    } finally {
      setBusy(false);
    }
  };

  const enabled = settings?.enabled ?? tournament.stripe_payments_enabled;

  return (
    <section className="tournament-edit-row" aria-label="参加費の決済">
      <div className="tournament-edit-label">
        <span>参加費の決済</span>
      </div>
      <div>
        <p>{enabled ? "振り込み・手渡し・Stripe カード決済" : "振り込み・手渡し"}</p>
        {settings && (
          <>
            {!settings.livemode && <p>Stripe テストモード</p>}
            {settings.ready ? (
              <div className="button-row">
                <button className="secondary-button" type="button" disabled={busy} onClick={() => runAction("dashboard")}>
                  Stripe ダッシュボード
                </button>
                <button className="primary-button" type="button" disabled={busy} onClick={() => runAction(enabled ? "disable" : "enable")}>
                  {enabled ? "Stripe 決済を無効にする" : "Stripe 決済を有効にする"}
                </button>
              </div>
            ) : (
              <>
                <p>Stripe で本人確認と参加費の受取口座を設定してください。</p>
                <button className="primary-button" type="button" disabled={busy} onClick={() => runAction("onboard")}>
                  {settings.connected ? "Stripe の登録を続ける" : "Stripe を連携する"}
                </button>
                {enabled && (
                  <button className="secondary-button" type="button" disabled={busy} onClick={() => runAction("disable")}>
                    Stripe 決済を無効にする
                  </button>
                )}
              </>
            )}
          </>
        )}
        {busy && <p role="status">Stripe に接続しています…</p>}
        {message && <p className="error-text" role="alert">{message}</p>}
      </div>
    </section>
  );
}
