-- 新しく環境を作るときに1回実行する SQL(作り直しの初期状態)。
-- 既に動いている環境(本番など)はこのファイルで更新しない。supabase/ の migrations-*.sql を README の順に実行する
-- (このファイルは新規作成用に最新の形を保っているだけで、既存の表への変更をすべて含むとは限らない)。

-- 申請テーブル
create table if not exists applications (
  id uuid primary key default gen_random_uuid(),
  applicant_name text not null,
  applicant_email text not null,
  applicant_type text not null check (applicant_type in ('group', 'individual')),
  video_path text not null,
  video_duration_seconds numeric not null,
  media_type text not null default 'video' check (media_type in ('video', 'image')),
  status text not null default 'pending' check (status in ('pending', 'displaying', 'queued', 'rejected', 'expired')),
  rejection_reason text,
  display_order integer,
  reviewed_by text,
  reviewed_at timestamptz,
  requested_display_days integer not null default 14 check (requested_display_days between 1 and 90),
  displaying_started_at timestamptz,
  expired_at timestamptz,
  -- MAGI(AIの一次確認)のまとめ。null は未確認
  magi_result text check (magi_result is null or magi_result in ('clear', 'needs_review', 'error')),
  auto_approved boolean not null default false,
  -- MAGI の確認を始めた時刻・終えた時刻(始めたのに終わっていないまま5分過ぎたら「途中で止まった」)
  magi_started_at timestamptz,
  magi_finished_at timestamptz,
  -- AIの一次確認に同意した時刻(同意が無い申請は null)
  magi_consent_at timestamptz,
  created_at timestamptz not null default now()
);

-- 既存環境向け: applicationsテーブル作成済みの場合にカラム追加・statusのexpired許可を反映する
alter table applications add column if not exists media_type text not null default 'video' check (media_type in ('video', 'image'));
alter table applications add column if not exists requested_display_days integer not null default 14 check (requested_display_days between 1 and 90);
alter table applications add column if not exists displaying_started_at timestamptz;
alter table applications add column if not exists expired_at timestamptz;
alter table applications drop constraint if exists applications_status_check;
alter table applications add constraint applications_status_check check (status in ('pending', 'displaying', 'queued', 'rejected', 'expired'));
alter table applications add column if not exists magi_result text;
alter table applications drop constraint if exists applications_magi_result_check;
alter table applications add constraint applications_magi_result_check
  check (magi_result is null or magi_result in ('clear', 'needs_review', 'error'));
alter table applications add column if not exists auto_approved boolean not null default false;
alter table applications add column if not exists magi_started_at timestamptz;
alter table applications add column if not exists magi_finished_at timestamptz;
alter table applications add column if not exists magi_consent_at timestamptz;

create index if not exists applications_status_idx on applications (status);
create index if not exists applications_display_order_idx on applications (display_order);

-- 動画保存用バケット(SupabaseダッシュボードまたはこのSQLで作成)
-- file_size_limit はアプリの MAX_UPLOAD_BYTES(既定50MB)と揃える。
-- allowed_mime_types は署名付きURLへの直接アップロードで HTML などを置かれないための保険。
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'videos', 'videos', true, 52428800,
  array['image/jpeg', 'image/png', 'image/webp', 'video/mp4', 'video/webm', 'video/quicktime']
)
on conflict (id) do nothing;

-- 表示設定(ディスプレイの向き)。常に id=1 の1行のみを更新して使う。
create table if not exists display_settings (
  id integer primary key default 1,
  orientation text not null default 'landscape' check (orientation in ('landscape', 'portrait')),
  -- 却下メールを送るかどうか(false の間は送らずに notification_logs へ保留として記録する)
  reject_mail_enabled boolean not null default false,
  -- MAGI のモード。off(停止)/ log_only(記録だけ)/ show(判定を表示)/ auto(自動承認)
  magi_mode text not null default 'off',
  updated_at timestamptz not null default now(),
  constraint display_settings_single_row check (id = 1)
);

-- 既存環境向け: display_settings 作成済みの場合に列を追加する
alter table display_settings add column if not exists reject_mail_enabled boolean not null default false;
alter table display_settings add column if not exists magi_mode text not null default 'off';
alter table display_settings drop constraint if exists display_settings_magi_mode_check;
alter table display_settings add constraint display_settings_magi_mode_check
  check (magi_mode in ('off', 'log_only', 'show', 'auto'));

insert into display_settings (id, orientation)
values (1, 'landscape')
on conflict (id) do nothing;

-- 申請者への通知(審査結果メール)の記録。送信の試み1回につき1行。
-- status の held は却下メールの送信停止中に保留したもの。subject / body をそのまま後で送る。
-- resolved_at / resolution は、保留の行をあとで送った(sent)か破棄した(discarded)か。
-- sending は送信中(送る直前に付ける。resolved_at は送信を始めた日時)。5分を過ぎても sending の行は「要確認」として管理画面に出る。
-- application_id は申請を消すと null になる(送信の記録は残す)。
create table if not exists notification_logs (
  id uuid primary key default gen_random_uuid(),
  application_id uuid constraint notification_logs_application_id_fkey
    references applications(id) on delete set null,
  kind text not null constraint notification_logs_kind_check
    check (kind in ('approved', 'rejected', 'auto_approved')),
  recipient text not null,
  status text not null constraint notification_logs_status_check
    check (status in ('sent', 'failed', 'skipped', 'held', 'discarded')),
  error text,
  message_id text,
  subject text,
  body text,
  resolved_at timestamptz,
  resolution text constraint notification_logs_resolution_check
    check (resolution is null or resolution in ('sending', 'sent', 'discarded')),
  created_at timestamptz not null default now()
);

create index if not exists notification_logs_application_id_idx on notification_logs (application_id);
create index if not exists notification_logs_held_idx on notification_logs (created_at)
  where status = 'held' and resolved_at is null;
create index if not exists notification_logs_sending_idx on notification_logs (resolved_at)
  where status = 'held' and resolution = 'sending';

-- MAGI(AIの一次確認)の判定ごとの記録。1判定1行。
-- reviewer: A・B(判定)/ C(点検)/ qr(QRコードの照合)/ redact(個人情報を隠した結果。読み取った文字そのものは残さない)
create table if not exists ai_reviews (
  id uuid primary key default gen_random_uuid(),
  application_id uuid not null constraint ai_reviews_application_id_fkey
    references applications(id) on delete cascade,
  reviewer text not null constraint ai_reviews_reviewer_check
    check (reviewer in ('A', 'B', 'C', 'qr', 'redact')),
  model text,
  verdict text,
  rules text[] not null default '{}',
  reason text,
  raw_json jsonb,
  latency_ms integer,
  error text,
  created_at timestamptz not null default now()
);

create index if not exists ai_reviews_application_id_idx on ai_reviews (application_id);
-- 無料枠の回数の見張り(モデルごと・直近24時間の件数)と試行の集計用
create index if not exists ai_reviews_model_created_at_idx on ai_reviews (model, created_at);

-- 新しい表を API に自動公開しない設定のプロジェクトでは権限が付かないため、service_role に明示的に付ける
grant select, insert, update, delete on public.applications to service_role;
grant select, insert, update on public.display_settings to service_role;
grant select, insert, update on public.notification_logs to service_role;
grant select, insert on public.ai_reviews to service_role;

-- RLS を有効にする(ポリシーは作らない)。
-- アプリはサーバー側から service_role で操作し、service_role は RLS をバイパスする。
-- anon キーで直接テーブルを読み書きされないよう、ポリシーなしで全拒否にしておく。
alter table applications enable row level security;
alter table display_settings enable row level security;
alter table notification_logs enable row level security;
alter table ai_reviews enable row level security;
