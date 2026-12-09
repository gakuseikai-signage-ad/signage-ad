-- 0.6.0(MAGI 第2段階: 判定の表示・試行の集計・無料枠の見張り)で、本番の Supabase に人が手で実行する SQL。
-- Supabase ダッシュボードの SQL Editor で、上から順に実行する。何度実行しても結果が変わらないように書いてある。
-- 実行前に、Database → Backups でバックアップがあることを確認すること。
-- 先に migrations-2026-12-magi.sql を実行済みであること。
-- 0.6.0 をデプロイする前に実行すること(列が無いと、確認を始めるときの更新が失敗し、記録が残らなくなる)。

-- 1. 確認を始めた時刻・終えた時刻
--    始めたのに終えた時刻が無いまま5分過ぎた申請は、管理画面で「確認が途中で止まりました」と出す(本当の「要確認」と分ける)
--    この SQL より前に確認した行は両方 null のまま(要確認で判定の記録が0件なら、途中で止まったものとして扱う)
alter table applications add column if not exists magi_started_at timestamptz;
alter table applications add column if not exists magi_finished_at timestamptz;

-- 2. 無料枠の回数の見張り(モデルごと・直近24時間の件数)と試行の集計のための索引
create index if not exists ai_reviews_model_created_at_idx on ai_reviews (model, created_at);

-- 確認用
select column_name, data_type from information_schema.columns
where table_name = 'applications' and column_name in ('magi_started_at', 'magi_finished_at');
select indexname from pg_indexes where tablename = 'ai_reviews';

-- 3. PostgREST(Supabase の API)に新しい列を読み込み直させる(実行直後から API で使えるように)
notify pgrst, 'reload schema';
