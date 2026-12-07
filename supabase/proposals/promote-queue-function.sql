-- 【案・未適用】待機キューの繰り上げ・承認をデータベース側で直列化する関数。
-- 今回(2026-12)は適用しない。アプリは「件数を数えてから更新」を別々の問い合わせで行うため、
-- 管理者2人が同時に承認した・ポーリングと承認が重なった、などの場合に表示中が一時的に上限を超えることがある。
-- 学生会の運用規模では実害が小さいため見送り。導入するときは、アプリの promoteQueued / 承認処理を
-- supabase.rpc('promote_queued', { max_slots }) の呼び出しに置き換える。

create or replace function promote_queued(max_slots integer)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  free_slots integer;
  next_order integer;
  promoted integer := 0;
  q record;
begin
  -- 同時実行を1本に絞る(トランザクション終了で自動解放)
  perform pg_advisory_xact_lock(hashtext('applications_display_slots'));

  select max_slots - count(*) into free_slots from applications where status = 'displaying';
  if free_slots <= 0 then
    return 0;
  end if;

  select coalesce(max(display_order), 0) + 1 into next_order
  from applications where status = 'displaying';

  for q in
    select id from applications
    where status = 'queued'
    order by reviewed_at asc
    limit free_slots
    for update skip locked
  loop
    update applications
    set status = 'displaying', display_order = next_order, displaying_started_at = now()
    where id = q.id;
    next_order := next_order + 1;
    promoted := promoted + 1;
  end loop;

  return promoted;
end;
$$;

revoke all on function promote_queued(integer) from public, anon, authenticated;
