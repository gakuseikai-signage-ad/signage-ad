import { NextRequest, NextResponse } from "next/server";
import { requireAdmin } from "@/lib/adminAuth";
import { createServiceRoleClient } from "@/lib/supabase/server";
import { MAGI_STALE_MS } from "@/lib/magi/config";
import { readMagiMode } from "@/lib/magi/mode";
import { canRerunMagi, magiStatus } from "@/lib/magi/status";
import { triggerMagiReview } from "@/lib/magi/trigger";

// 「AIの確認をやり直す」。確認が途中で止まった(または まだ確認していない)未対応の申請だけを対象に、
// 押さえた印を外してから確認を始め直す。モードが停止のときは受け付けない。
// 承認・却下には何も影響させない(確認の結果は記録と表示だけ)
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const admin = await requireAdmin();
  if (!admin.ok) return admin.response;

  const { id } = await params;
  const supabase = createServiceRoleClient();

  const mode = await readMagiMode(supabase);
  if (mode === "off") {
    return NextResponse.json({ error: "MAGI が停止中のため、やり直せません。" }, { status: 409 });
  }

  const { data: app, error: readError } = await supabase
    .from("applications")
    .select("id, status, magi_result, magi_started_at, magi_finished_at, magi_consent_at")
    .eq("id", id)
    .maybeSingle();
  if (readError) {
    console.error("[magi-rerun] 申請の取得に失敗", { id }, readError.message);
    return NextResponse.json({ error: "申請を取得できませんでした。" }, { status: 500 });
  }
  if (!app || app.status !== "pending") {
    return NextResponse.json({ error: "未対応の申請だけやり直せます。画面を更新してください。" }, { status: 409 });
  }
  if (!app.magi_consent_at) {
    return NextResponse.json(
      { error: "AIの確認への同意がない申請のため、AIに送れません。" },
      { status: 409 }
    );
  }

  // 始めた時刻の無い古い行(0.6.0 より前)は、判定の記録が0件のときだけ途中で止まったとみなす
  let reviewRowCount: number | null = null;
  if (!app.magi_started_at && app.magi_result !== null) {
    const { count, error } = await supabase
      .from("ai_reviews")
      .select("id", { count: "exact", head: true })
      .eq("application_id", id);
    if (error) {
      console.error("[magi-rerun] 判定の記録の取得に失敗", { id }, error.message);
      return NextResponse.json({ error: "申請を取得できませんでした。" }, { status: 500 });
    }
    reviewRowCount = count ?? 0;
  }
  if (!canRerunMagi(magiStatus(app, reviewRowCount))) {
    return NextResponse.json(
      { error: "確認中か、確認が済んでいます。画面を更新してください。" },
      { status: 409 }
    );
  }

  // 1回の更新で印を外す。条件は「未対応・終わっていない・始めて5分以上たった(または始めた時刻が無い)」。
  // 2人が同時に押しても、確認が始まった行(始めた時刻が新しい)は外さない
  const staleBefore = new Date(Date.now() - MAGI_STALE_MS).toISOString();
  const { data: reset, error: resetError } = await supabase
    .from("applications")
    .update({ magi_result: null, magi_started_at: null, magi_finished_at: null })
    .eq("id", id)
    .eq("status", "pending")
    .is("magi_finished_at", null)
    .or(`magi_started_at.is.null,magi_started_at.lt."${staleBefore}"`)
    .select("id");
  if (resetError) {
    console.error("[magi-rerun] やり直しの準備に失敗", { id }, resetError.message);
    return NextResponse.json({ error: "やり直しの準備に失敗しました。" }, { status: 500 });
  }
  if (!reset || reset.length === 0) {
    return NextResponse.json(
      { error: "確認中か、確認が済んでいます。画面を更新してください。" },
      { status: 409 }
    );
  }

  const started = await triggerMagiReview(supabase, id, req.url);
  if (!started) {
    // 印は外れたまま(未確認)。もう一度押せばやり直せる
    return NextResponse.json(
      { error: "確認を始められませんでした。時間をおいてもう一度押してください。" },
      { status: 502 }
    );
  }
  return NextResponse.json({ ok: true });
}
