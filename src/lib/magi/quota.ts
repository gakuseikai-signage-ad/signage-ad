import type { createServiceRoleClient } from "@/lib/supabase/server";
import { FREE_TIER_GUARD_RATIO, USAGE_WINDOW_MS, dailyLimitFor } from "./config";

// 無料枠の回数の見張り。AI を呼ぶ前に、直近24時間に使った回数をモデルごとに数え、
// 次の1件で上限の9割を超えそうなら呼ばない(要確認で終える)。
// 数えるのは「実際に呼んだ」判定の行だけ(reviewer が A・B・C で latency_ms がある行。成功も失敗も含む)。
// 呼ばなかった行(キー未設定・時間不足・この見張りで止めた)は latency_ms が null なので数えない

type SupabaseServiceClient = ReturnType<typeof createServiceRoleClient>;

export type UsageByModel = Record<string, number>;

export const QUOTA_SKIP_REASON = "無料枠の上限に近いためAIを呼ばなかった";

// 1件の申請で、モデルごとに何回呼ぶか(B と C が同じモデルなら、そのモデルは2回)
export function requiredCalls(models: { A: string; B: string; C: string }): UsageByModel {
  const out: UsageByModel = {};
  for (const m of [models.A, models.B, models.C]) out[m] = (out[m] ?? 0) + 1;
  return out;
}

export type QuotaCheck =
  | { blocked: false }
  | { blocked: true; model: string; used: number; limit: number };

// usage は直近24時間に使った回数。どれか1つのモデルでも、次の1件で上限の9割を超えるなら止める
export function checkQuota(
  models: { A: string; B: string; C: string },
  usage: UsageByModel,
  limitFor: (model: string) => number = (m) => dailyLimitFor(m)
): QuotaCheck {
  for (const [model, need] of Object.entries(requiredCalls(models))) {
    const limit = limitFor(model);
    const used = usage[model] ?? 0;
    if (used + need > Math.floor(limit * FREE_TIER_GUARD_RATIO)) {
      return { blocked: true, model, used, limit };
    }
  }
  return { blocked: false };
}

// 直近24時間にモデルごとに呼んだ回数(モデルごとに件数だけを数える問い合わせを1回ずつ)。
// 数えられなかったら null(呼び出し側は見張りを飛ばす。上限を超えても 429 が返るだけで、料金はかからないため)
export async function countRecentRequests(
  supabase: SupabaseServiceClient,
  models: string[],
  now: number = Date.now()
): Promise<UsageByModel | null> {
  const since = new Date(now - USAGE_WINDOW_MS).toISOString();
  const distinct = [...new Set(models)];
  try {
    const counts = await Promise.all(
      distinct.map(async (model) => {
        const { count, error } = await supabase
          .from("ai_reviews")
          .select("id", { count: "exact", head: true })
          .eq("model", model)
          .in("reviewer", ["A", "B", "C"])
          .not("latency_ms", "is", null)
          .gte("created_at", since);
        if (error) throw new Error(error.message);
        return [model, count ?? 0] as const;
      })
    );
    return Object.fromEntries(counts);
  } catch (err) {
    console.error("[magi] 無料枠の使用回数を数えられません", err instanceof Error ? err.message : err);
    return null;
  }
}
