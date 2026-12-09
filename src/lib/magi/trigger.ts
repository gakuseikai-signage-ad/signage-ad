import type { createServiceRoleClient } from "@/lib/supabase/server";
import { readMagiMode } from "./mode";

type SupabaseServiceClient = ReturnType<typeof createServiceRoleClient>;

// 申請の確定(api/applications/confirm)から、レスポンスのあとで MAGI の確認を始める。
// 重い処理(顔検出・OCR・ffmpeg)は別の関数(api/magi/review)で動かし、確定の関数には含めない。
// ここでの失敗は申請の受け付けに影響させない(記録だけ残す)。
// 管理画面の「AIの確認をやり直す」からも呼ぶ。始められたら true を返す

const TRIGGER_TIMEOUT_MS = 10_000;

export async function triggerMagiReview(
  supabase: SupabaseServiceClient,
  applicationId: string,
  requestUrl: string
): Promise<boolean> {
  try {
    const mode = await readMagiMode(supabase);
    if (mode === "off") return false;

    const secret = process.env.MAGI_INTERNAL_SECRET?.trim();
    if (!secret) {
      console.error("[magi] MAGI_INTERNAL_SECRET が未設定のため確認を始めません", { applicationId });
      return false;
    }

    // 呼び先は MAGI_BASE_URL。本番では必ず設定する(受けたリクエストの Host から合言葉の送り先を決めないため)。
    // 開発中だけ、無ければ申請を受けた URL と同じオリジンを使う
    const configured = process.env.MAGI_BASE_URL?.trim();
    if (!configured && process.env.VERCEL_ENV === "production") {
      console.error("[magi] 本番で MAGI_BASE_URL が未設定のため確認を始めません", { applicationId });
      return false;
    }
    const base = configured || new URL(requestUrl).origin;
    const res = await fetch(new URL("/api/magi/review", base), {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-magi-secret": secret },
      body: JSON.stringify({ application_id: applicationId }),
      signal: AbortSignal.timeout(TRIGGER_TIMEOUT_MS),
      // 転送先へ合言葉を持っていかない
      redirect: "error",
    });
    if (!res.ok) {
      console.error("[magi] 確認の開始に失敗", { applicationId, status: res.status });
      return false;
    }
    return true;
  } catch (err) {
    console.error("[magi] 確認の開始中に例外", { applicationId }, err);
    return false;
  }
}
