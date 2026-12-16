# React + Vite

This template provides a minimal setup to get React working in Vite with HMR and some ESLint rules.

Currently, two official plugins are available:

- [@vitejs/plugin-react](https://github.com/vitejs/vite-plugin-react/blob/main/packages/plugin-react) uses [Oxc](https://oxc.rs)
- [@vitejs/plugin-react-swc](https://github.com/vitejs/vite-plugin-react/blob/main/packages/plugin-react-swc) uses [SWC](https://swc.rs/)

## React Compiler

The React Compiler is not enabled on this template because of its impact on dev & build performances. To add it, see [this documentation](https://react.dev/learn/react-compiler/installation).

## Expanding the ESLint configuration

If you are developing a production application, we recommend using TypeScript with type-aware lint rules enabled. Check out the [TS template](https://github.com/vitejs/vite/tree/main/packages/create-vite/template-react-ts) for information on how to integrate TypeScript and [`typescript-eslint`](https://typescript-eslint.io) in your project.

## Supabase signup approval flow

Apply `supabase/migrations/20260510_affiliation_approval_flow.sql` before using the new signup approval flow. The migration adds `profiles.approval_status`, creates `affiliation_join_requests`, updates `handle_new_user()`, and adds the approval/rejection RPCs used by the app.

Supabase Auth email confirmation also needs Dashboard settings:

- Authentication > Providers > Email: enable Confirm email.
- Authentication > URL Configuration: set Site URL to the app origin.
- Redirect URLs: add `http://localhost:5173/auth/callback` and the production `/auth/callback` URL.

## 大会参加費の Stripe Connect 決済

大会の作成者が「大会管理 → 編集する → 参加費の決済」から日本の Stripe Express アカウントを連携し、本人確認と受取口座を登録してから、大会ごとにカード決済を有効にできます。当選者は「申込状況」の「入金済みにする」から、振り込み・手渡しの入金連絡とキャッシュレス決済を選べます。振り込み・手渡しは主催者が入金を確認し、Stripe Checkout は入金を確認すると自動で「参加確定」になります。

参加費は申込時の級をもとにサーバーで決まります。A・B 級は 2,500 円、C・D 級は 2,000 円、E 級は 1,500 円です。参加費が未設定の F 級を含む大会では Stripe 決済を有効にできません。

### Supabase と Stripe の設定

1. 日本の Stripe プラットフォームアカウントで Connect と Express を設定します。動作確認は Stripe のテストモードと検証用 Supabase プロジェクトで実施してください。
2. 検証先に `20261216230208_stripe_connect_payments.sql`、`20261216230221_unify_unpaid_application_status.sql`、`20261216231946_allow_manual_and_stripe_payments.sql` を順に適用してから、Edge Functions `stripe-payments` と `stripe-webhook` をデプロイします。既存の Supabase プロジェクトはスキーマを前提とするため、空のデータベースには先に既存のスキーマが必要です。
3. Stripe Dashboard の Webhook で、プラットフォームの「自分のアカウント」のイベント `checkout.session.completed` と `checkout.session.expired` を選択します。送信先は `https://<PROJECT_REF>.supabase.co/functions/v1/stripe-webhook` です。
4. Supabase の Edge Functions シークレットに `STRIPE_SECRET_KEY`、Webhook の署名シークレット `STRIPE_WEBHOOK_SECRET`、アプリのオリジン `STRIPE_APP_URL` を登録します。`STRIPE_APP_URL` にはフロントエンドの URL を指定します。キーと署名シークレットは同じ Stripe モードのものを使い、本番では本番用の値を設定してください。
5. フロントエンドをデプロイし、検証用大会で、Stripe 連携、当選者の支払い、参加確定、決済画面から戻った後の再開を確認します。主催者は大会ごとにキャッシュレス決済を有効化できます。

売上は Destination Charge で大会主催者の Stripe アカウントに移り、サービス独自の手数料は差し引きません。Stripe の処理手数料はプラットフォームが負担します。返金はプラットフォームの Stripe Dashboard で処理し、必要に応じて移転を取り消してください。返金による申込状況の自動更新は対象外です。
