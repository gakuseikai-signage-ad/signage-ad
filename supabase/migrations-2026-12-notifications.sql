-- 0.4.0(審査結果の自動メール)で、本番の Supabase に人が手で実行する SQL。
-- Supabase ダッシュボードの SQL Editor で、上から順に実行する。何度実行しても結果が変わらないように書いてある。
-- 実行前に、Database → Backups でバックアップがあることを確認すること。

-- 1. 却下メールを送るかどうか(試運転中は false = 送らずに保留として記録する)。承認メールには影響しない
alter table display_settings add column if not exists reject_mail_enabled boolean not null default false;

-- 2. 申請者への通知の記録。送信の試み1回につき1行。
--    status: sent(送信済み)/ failed(失敗)/ skipped(メール設定なし)/ held(却下メールの送信停止中で保留)/ discarded(予備)
--    subject / body: 送った(または送る予定の)件名と本文。保留分はこれをそのまま後で送る
--    resolved_at / resolution: 保留(held)の行を、あとで送った(sent)か破棄した(discarded)か。
--      sending は送信中(送る直前に付ける)。sending のまま5分を過ぎた行は「送信できたか不明(要確認)」として管理画面に出る。
--      sending の間の resolved_at は送信を始めた日時
--    application_id: 申請を消しても送信の記録は残す(on delete set null)
create table if not exists notification_logs (
  id uuid primary key default gen_random_uuid(),
  application_id uuid constraint notification_logs_application_id_fkey
    references applications(id) on delete set null,
  kind text not null,
  recipient text not null,
  status text not null,
  error text,
  message_id text,
  subject text,
  body text,
  resolved_at timestamptz,
  resolution text,
  created_at timestamptz not null default now()
);

-- 列・制約は、表を先に作った環境でも揃うよう個別にも足す
alter table notification_logs add column if not exists subject text;
alter table notification_logs add column if not exists body text;
alter table notification_logs add column if not exists resolved_at timestamptz;
alter table notification_logs add column if not exists resolution text;

-- 旧版(not null + on delete cascade)で表を作った環境でも、null 可 + on delete set null に揃える
alter table notification_logs alter column application_id drop not null;
alter table notification_logs drop constraint if exists notification_logs_application_id_fkey;
alter table notification_logs add constraint notification_logs_application_id_fkey
  foreign key (application_id) references applications(id) on delete set null;

alter table notification_logs drop constraint if exists notification_logs_kind_check;
alter table notification_logs add constraint notification_logs_kind_check
  check (kind in ('approved', 'rejected', 'auto_approved'));

alter table notification_logs drop constraint if exists notification_logs_status_check;
alter table notification_logs add constraint notification_logs_status_check
  check (status in ('sent', 'failed', 'skipped', 'held', 'discarded'));

alter table notification_logs drop constraint if exists notification_logs_resolution_check;
alter table notification_logs add constraint notification_logs_resolution_check
  check (resolution is null or resolution in ('sending', 'sent', 'discarded'));

create index if not exists notification_logs_application_id_idx on notification_logs (application_id);
-- 保留中(未処理)の一覧を引くため
create index if not exists notification_logs_held_idx on notification_logs (created_at)
  where status = 'held' and resolved_at is null;
-- 送信中のまま止まった(要確認)行を引くため
create index if not exists notification_logs_sending_idx on notification_logs (resolved_at)
  where status = 'held' and resolution = 'sending';

-- 3. RLS を有効化(ポリシーなし = anon / authenticated からは全拒否。service_role はバイパスする)
alter table notification_logs enable row level security;

-- 4. このプロジェクトは新しい表を API に自動公開しない設定のため、service_role に明示的に権限を付ける
grant select, insert, update on public.notification_logs to service_role;

-- 確認用
select column_name, data_type, column_default from information_schema.columns
where table_name = 'display_settings' and column_name = 'reject_mail_enabled';
select relname, relrowsecurity from pg_class where relname = 'notification_logs';
select column_name, is_nullable from information_schema.columns
where table_name = 'notification_logs' and column_name = 'application_id';
select conname, pg_get_constraintdef(oid) from pg_constraint
where conrelid = 'notification_logs'::regclass and conname in
  ('notification_logs_application_id_fkey', 'notification_logs_resolution_check');
select privilege_type from information_schema.role_table_grants
where table_name = 'notification_logs' and grantee = 'service_role';

-- 5. PostgREST(Supabase の API)に新しい表・列を読み込み直させる(実行直後から API で使えるように)
notify pgrst, 'reload schema';
