-- 0.5.0(MAGI: AIによる一次確認・第1段階)で、本番の Supabase に人が手で実行する SQL。
-- Supabase ダッシュボードの SQL Editor で、上から順に実行する。何度実行しても結果が変わらないように書いてある。
-- 実行前に、Database → Backups でバックアップがあることを確認すること。
-- 先に migrations-2026-12.sql と migrations-2026-12-notifications.sql を実行済みであること。

-- 1. MAGI のモード(初期値 off = 何もしない)
--    off: 停止 / log_only: 記録だけ(管理画面に出さない) / show: 判定を表示 / auto: 自動承認
--    第1段階で使うのは off と log_only だけ(show と auto は API が受け付けない)
alter table display_settings add column if not exists magi_mode text not null default 'off';
alter table display_settings drop constraint if exists display_settings_magi_mode_check;
alter table display_settings add constraint display_settings_magi_mode_check
  check (magi_mode in ('off', 'log_only', 'show', 'auto'));

-- 2. 申請ごとの MAGI のまとめ
--    magi_result: clear(全員問題なし)/ needs_review(要確認)/ error(素材の準備などで止まった)/ null(未確認)
--    auto_approved: 自動承認したか(次の段階で使う)
alter table applications add column if not exists magi_result text;
alter table applications drop constraint if exists applications_magi_result_check;
alter table applications add constraint applications_magi_result_check
  check (magi_result is null or magi_result in ('clear', 'needs_review', 'error'));
alter table applications add column if not exists auto_approved boolean not null default false;

-- 3. 判定ごとの記録。1判定1行
--    reviewer: A・B(判定)/ C(点検)/ qr(QRコードの照合)/ redact(個人情報を隠した結果。読み取った文字そのものは残さない)
--    rules: A・B は当たった基準(R1〜R4)、C は見つけたもの(phone など)
--    application_id: 申請を消すと記録も消す(画像の判定の記録を、申請より長く残さないため)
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

-- 4. RLS を有効化(ポリシーなし = anon / authenticated からは全拒否。service_role はバイパスする)
alter table ai_reviews enable row level security;

-- 5. このプロジェクトは新しい表を API に自動公開しない設定のため、service_role に明示的に権限を付ける
grant select, insert on public.ai_reviews to service_role;

-- 確認用
select column_name, data_type, column_default from information_schema.columns
where table_name = 'display_settings' and column_name = 'magi_mode';
select column_name, data_type, column_default from information_schema.columns
where table_name = 'applications' and column_name in ('magi_result', 'auto_approved');
select relname, relrowsecurity from pg_class where relname = 'ai_reviews';
select privilege_type from information_schema.role_table_grants
where table_name = 'ai_reviews' and grantee = 'service_role';

-- 6. PostgREST(Supabase の API)に新しい表・列を読み込み直させる(実行直後から API で使えるように)
notify pgrst, 'reload schema';
