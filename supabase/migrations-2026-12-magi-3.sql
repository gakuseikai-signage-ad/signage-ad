-- 0.7.0(MAGI: AIの一次確認の告知と同意の記録)で、本番の Supabase に人が手で実行する SQL。
-- Supabase ダッシュボードの SQL Editor で、上から順に実行する。何度実行しても結果が変わらないように書いてある。
-- 実行前に、Database → Backups でバックアップがあることを確認すること。
-- 先に migrations-2026-12-magi-2.sql を実行済みであること。
-- 0.7.0 をデプロイする前に実行すること(列が無いと、MAGI が有効なときの申請登録・確認開始・やり直しが失敗する)。

-- 1. AIの一次確認に同意した時刻(同意が無い申請は null のまま。MAGI は null の行を AI に送らない)
alter table applications add column if not exists magi_consent_at timestamptz;

-- 確認用
select column_name, data_type from information_schema.columns
where table_name = 'applications' and column_name = 'magi_consent_at';

-- 2. PostgREST(Supabase の API)に新しい列を読み込み直させる(実行直後から API で使えるように)
notify pgrst, 'reload schema';
