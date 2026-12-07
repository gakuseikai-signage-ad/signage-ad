import { createServiceRoleClient } from "@/lib/supabase/server";
import { getDeadline } from "@/lib/expiry";
import { MAX_DISPLAY_SLOTS } from "@/lib/config";

type SupabaseServiceClient = ReturnType<typeof createServiceRoleClient>;

// 表示中の件数。取得に失敗したら null(呼び出し側は枠判定をしない)
export async function countDisplaying(supabase: SupabaseServiceClient): Promise<number | null> {
  const { count, error } = await supabase
    .from("applications")
    .select("id", { count: "exact", head: true })
    .eq("status", "displaying");
  if (error) {
    console.error("[queue] 表示中件数の取得に失敗", error);
    return null;
  }
  return count ?? 0;
}

// 表示中の末尾の次の display_order。取得に失敗したら null
export async function nextDisplayOrder(supabase: SupabaseServiceClient): Promise<number | null> {
  const { data, error } = await supabase
    .from("applications")
    .select("display_order")
    .eq("status", "displaying")
    .order("display_order", { ascending: false, nullsFirst: false })
    .limit(1)
    .maybeSingle();
  if (error) {
    console.error("[queue] display_order の取得に失敗", error);
    return null;
  }
  return (data?.display_order ?? 0) + 1;
}

// 空き枠があれば待機キューの先頭(reviewed_at最古)から繰り上げる。
// 枠数の確認から更新までは直列化されていないため、同時操作で一時的に上限を超えることはありうる
// (完全な直列化案は supabase/proposals/promote-queue-function.sql)。
export async function promoteQueued(supabase: SupabaseServiceClient): Promise<void> {
  const displayingCount = await countDisplaying(supabase);
  if (displayingCount === null) return;

  const freeSlots = MAX_DISPLAY_SLOTS - displayingCount;
  if (freeSlots <= 0) return;

  const { data: queued, error: queuedError } = await supabase
    .from("applications")
    .select("id")
    .eq("status", "queued")
    .order("reviewed_at", { ascending: true })
    .limit(freeSlots);
  if (queuedError) {
    console.error("[queue] 待機キューの取得に失敗", queuedError);
    return;
  }
  if (!queued || queued.length === 0) return;

  let nextOrder = await nextDisplayOrder(supabase);
  if (nextOrder === null) return;

  for (const q of queued) {
    const { data: updated, error } = await supabase
      .from("applications")
      .update({
        status: "displaying",
        display_order: nextOrder,
        displaying_started_at: new Date().toISOString(),
      })
      .eq("id", q.id)
      .eq("status", "queued")
      .select("id");
    if (error) {
      console.error("[queue] 繰り上げに失敗", q.id, error);
      continue;
    }
    if (updated && updated.length > 0) nextOrder += 1;
  }
}

// 表示中(displaying)の申請のうち、申請者が指定した掲載期間(requested_display_days)を
// displaying_started_atから過ぎたものを自動でexpiredへ移行し、空いた枠に待機キューの
// 先頭(reviewed_at最古)から繰り上げる。常駐サーバーを持たない構成のため、ラズパイの
// ポーリング(/api/display/applications)と管理画面表示のたびに呼び出すことで代替する。
export async function expireOverdueApplications(supabase: SupabaseServiceClient) {
  const { data: displaying, error: selectError } = await supabase
    .from("applications")
    .select("id, displaying_started_at, requested_display_days")
    .eq("status", "displaying");

  if (selectError) {
    console.error("[expire] 表示中一覧の取得に失敗", selectError);
    return;
  }

  const now = Date.now();
  const overdue = (displaying ?? []).flatMap((a) => {
    if (!a.displaying_started_at) return [];
    const deadline = getDeadline(a.displaying_started_at, a.requested_display_days);
    return deadline.getTime() <= now ? [{ id: a.id, deadline }] : [];
  });

  // 検知は次回ポーリング時になるため、expired_atには検知時刻ではなく本来の期限を記録する
  for (const o of overdue) {
    const { error } = await supabase
      .from("applications")
      .update({ status: "expired", display_order: null, expired_at: o.deadline.toISOString() })
      .eq("id", o.id)
      .eq("status", "displaying");
    if (error) console.error("[expire] 期限切れへの更新に失敗", o.id, error);
  }

  await promoteQueued(supabase);
}
