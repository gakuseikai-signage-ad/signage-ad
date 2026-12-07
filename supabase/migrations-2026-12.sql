-- 2026-12 保守修正(maintenance-2026-12)で、本番の Supabase に人が手で実行する SQL。
-- Supabase ダッシュボードの SQL Editor で、上から順に実行する。何度実行しても結果が変わらないように書いてある。
-- 実行前に、Database → Backups でバックアップがあることを確認すること。

-- 1. expired_at 列(期限切れ・取り下げの日時)。未適用の環境向け
alter table applications add column if not exists expired_at timestamptz;

-- 2. status に expired を許可する
alter table applications drop constraint if exists applications_status_check;
alter table applications add constraint applications_status_check
  check (status in ('pending', 'displaying', 'queued', 'rejected', 'expired'));

-- 3. RLS を有効化(ポリシーなし = anon / authenticated からは全拒否。service_role はバイパスするのでアプリは影響を受けない)
alter table applications enable row level security;
alter table display_settings enable row level security;

-- 4. videos バケットのサイズ上限(50MB = アプリの MAX_UPLOAD_BYTES 既定値)と、受け付ける MIME
--    MAX_UPLOAD_BYTES を変えた場合は file_size_limit も同じ値にする。
--    プロジェクト全体のアップロード上限(Storage → Settings → Upload file size limit)が
--    これより小さいと、そちらが優先される(Free プランは 50MB まで)。
update storage.buckets
set file_size_limit = 52428800,
    allowed_mime_types = array['image/jpeg', 'image/png', 'image/webp', 'video/mp4', 'video/webm', 'video/quicktime']
where id = 'videos';

-- 確認用
select id, public, file_size_limit, allowed_mime_types from storage.buckets where id = 'videos';
select relname, relrowsecurity from pg_class where relname in ('applications', 'display_settings');
