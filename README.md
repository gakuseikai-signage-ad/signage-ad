# signage-ad

学内デジタルサイネージの学生広告活用システム(学生会サイネージ)。
サークル・個人が動画・画像を申請し、学生会が承認したものをラズパイ+ディスプレイでローテーション表示する。

## 構成

- `/apply` — 申請フォーム(誰でもアクセス可)。動画の尺・ファイルサイズ・形式をブラウザ側で先にチェックする
  - ファイルはブラウザから Supabase Storage へ署名付きURLで直接アップロードする(Vercel の本文上限 約4.5MB を避けるため)
  - 流れ: `POST /api/applications`(入力検証・署名付きURL発行)→ Storage へ PUT → `POST /api/applications/confirm`(実サイズとファイル先頭のバイトを検証して登録。不合格ならファイルを消す)
  - 確定されずに残ったファイル(`videos/incoming/`)は、3時間たったものを、管理画面を開いたときと表示APIの呼び出し時(10分に1回まで)に消す
  - 署名付きURLの発行は、1つのIPにつき10分で30回まで(サーバーのインスタンスごとの簡易な制限。入力の不備で断った要求は数えない)
- `/admin` — 管理画面(学生会メンバーのみ、Google OAuth でログイン。`ALLOWED_ADMIN_EMAILS` と毎回照合)。承認/却下、表示中の取り下げ・削除、期限切れの再掲示、表示の向き
- `/display` — 表示クライアント(ラズパイの Chromium キオスクモードで開く)。`/api/display/applications` を60秒ごとにポーリングしてローテーション再生

## 環境変数

`.env.local.example` を `.env.local` にコピーして値を埋める。Vercel にも同じ名前で設定する。

| 名前 | 必須 | 内容 |
|---|---|---|
| `AUTH_SECRET`(または `NEXTAUTH_SECRET`) | 必須 | Auth.js のセッション暗号化キー。`openssl rand -base64 32` などで生成 |
| `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` | 必須 | Google Cloud Console で発行した OAuth クライアント |
| `ALLOWED_ADMIN_EMAILS` | 必須 | 管理画面に入れる Google アカウント(カンマ区切り) |
| `NEXT_PUBLIC_SUPABASE_URL` | 必須 | Supabase プロジェクトの URL |
| `SUPABASE_SERVICE_ROLE_KEY` | 必須 | service_role キー。サーバー側でのみ使い、ブラウザには渡さない |
| `GAS_MAIL_URL` / `GAS_MAIL_SECRET` | 推奨(メール送信方式のいずれか1つが必須) | 学生会アカウントに置いた Google Apps Script(`gas/mail-sender.gs`)のウェブアプリ URL と共有の秘密。両方あれば GAS 経由で学生会の Gmail から送る。秘密は十分長いランダム文字列にする(例: `node -e "console.log(crypto.randomUUID()+crypto.randomUUID())"`)。GAS 側のスクリプトプロパティ `MAIL_SECRET` と同じ値 |
| `GMAIL_USER` / `GMAIL_APP_PASSWORD` | 任意 | Gmail SMTP で送る(アプリパスワードが作れるアカウント向け)。16桁で、空白入りのまま貼ってもよい。GAS の設定があれば使わない |
| `MAIL_FROM_NAME` | 任意 | Gmail SMTP の差出人の表示名(既定「学生会サイネージ」)。From は `"<表示名>" <GMAIL_USER>`。GAS 方式の表示名は GAS 側のスクリプトプロパティ `MAIL_FROM_NAME` で決まる |
| `RESEND_API_KEY` / `RESEND_FROM_EMAIL` | 任意 | 予備。GAS と Gmail SMTP のどちらも未設定のときだけ使う |
| `MAX_DISPLAY_SLOTS` | 任意 | 同時表示の上限(既定 10) |
| `MAX_VIDEO_DURATION_SECONDS` | 任意 | 動画の尺の上限・秒(既定 30) |
| `MAX_UPLOAD_BYTES` | 任意 | ファイルサイズの上限・バイト(既定 52428800 = 50MB)。バケットの `file_size_limit` と揃える |

メールの送信方式は「GAS(`GAS_MAIL_URL` と `GAS_MAIL_SECRET`)→ Gmail SMTP(`GMAIL_USER` と `GMAIL_APP_PASSWORD`)→ Resend」の順で、設定がそろっている最初の1つだけを使う(失敗しても次の方式には切り替えない)。どれも未設定、または送信に失敗しても承認・却下は成立し、管理画面に「メール未送信」と出る。

anon キー(`NEXT_PUBLIC_SUPABASE_ANON_KEY`)は使っていない。上限値は `src/lib/config.ts` に集約しており、未設定・不正値なら既定値になる。
`/apply` と `/display` は静的に生成されるため、上限値を変えたら再デプロイする。

## セットアップ

1. 依存関係のインストール
   ```
   npm install
   ```

2. 環境変数を設定する(上の表)
   - Supabase プロジェクトを作成し、`supabase/schema.sql` を SQL Editor で実行(テーブル・videos バケット・RLS 有効化)
   - 既存の本番環境を更新するときは `supabase/migrations-2026-12.sql` を実行する
   - Google Cloud Console で OAuth クライアント ID を発行し、リダイレクト URI に `https://<ドメイン>/api/auth/callback/google` を登録
   - メール送信(GAS 方式。詳しくは `gas/mail-sender.gs` 冒頭のコメント): 学生会の Google アカウントで https://script.google.com に新しいプロジェクトを作り、`gas/mail-sender.gs` の内容を貼る → プロジェクトの設定でスクリプトプロパティ `MAIL_SECRET`(と任意で `MAIL_FROM_NAME`)を設定 → デプロイ →「新しいデプロイ」→ 種類「ウェブアプリ」、実行ユーザー「自分」、アクセス「全員」→ 初回の権限を許可 → 表示された URL を `GAS_MAIL_URL` に、`MAIL_SECRET` と同じ値を `GAS_MAIL_SECRET` に設定する。個人の Gmail の MailApp は1日の送信数に上限がある(目安 100通/日)
   - (GAS を使わない場合)2段階認証を有効にできるアカウントなら、https://myaccount.google.com/apppasswords でアプリパスワードを発行して `GMAIL_APP_PASSWORD` に設定する(`GMAIL_USER` はそのアカウントのアドレス)
   - Resend(予備)を使う場合は、Resend でドメイン認証を行う

3. ローカル起動
   ```
   npm run dev
   ```
   `.env.local` が本番の Supabase を指していると、申請・承認などの操作は本番のデータを書き換える。動作確認は検証用プロジェクトで行う。

## デプロイ

Vercel にデプロイし、環境変数を同様に設定する。ラズパイの表示クライアントはデプロイ後の URL の `/display` を開く
(手順は [docs/raspberry-pi-setup.md](docs/raspberry-pi-setup.md) を参照)。

## 運用ルール

- 動画の尺: 30秒まで。画像は10秒間表示。ファイルサイズは50MBまで(MP4・WebM・MOV / JPEG・PNG・WebP)
- 同時掲示: 10件まで。超えた分は承認順の待機キューに入り、枠が空くと繰り上がる
- 掲載期間: 1週間〜3か月(最大90日)。表示開始時点から数え、過ぎたら自動で期限切れ(データは残る。削除は管理画面から手動)
- 期限の検出は、表示画面のポーリングと管理画面の表示のついでに行う
- 期限切れの再掲示: 表示中(満枠なら不可)または待機キューへ戻せる。掲載期間は戻した時点から数え直す
- 掲載基準: 誹謗中傷・政治宗教勧誘・外部企業の営利広告は不可(学生の小規模な創作物販売は許可)
- 承認時は掲示開始または待機中を、却下時は理由を、申請者へ自動メールで知らせる。却下した申請のファイルは消す(申請の記録は残る)
- 表示画面は毎朝8時(日本時間)に1回自動で再読み込みし、デプロイした修正を取り込む

詳細は Obsidian Vault 側の `Projects/signage-ad.md` を参照。
