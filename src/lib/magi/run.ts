import { createServiceRoleClient } from "@/lib/supabase/server";
import { BUCKET } from "@/lib/uploads";
import { REVIEW_DEADLINE_MS, magiModels, type MagiResult } from "./config";
import { extractFrames } from "./frames";
import { readMagiMode } from "./mode";
import { runPipeline, type ReviewRow } from "./pipeline";
import { createProviderFromEnv } from "./provider";
import { countRecentRequests } from "./quota";

// 1件の申請を MAGI で確認し、ai_reviews と applications.magi_result に記録する。
// 結果は記録するだけで、承認・却下には影響させない(show のときだけ管理画面に出す)。
// 申請者の氏名・メールアドレスは読まない(AIにも記録にも渡らない)

// deadline は確認全体の締め切り(Date.now() の値)。コマの抜き出し・隠す処理・AI の呼び出しをこの中に収める
export async function runMagiReview(
  applicationId: string,
  deadline: number = Date.now() + REVIEW_DEADLINE_MS
): Promise<void> {
  const supabase = createServiceRoleClient();

  const mode = await readMagiMode(supabase);
  if (mode === "off") return;

  // 始める前に、同意があり・まだ確認していない行だけを needs_review にして自分の番として押さえる(1回の更新で行う)。
  // ・同じ申請で2回呼ばれても、押さえられた方だけが進む(AIの回数を無駄に使わない)
  // ・関数が途中で止められても(180秒の上限など)、null のまま残らず「要確認」になる。終わったら結果で上書きする
  // ・始めた時刻を残し、終わった時刻(magi_finished_at)が無いまま5分過ぎたら「途中で止まった」と見分ける
  const { data: app, error } = await supabase
    .from("applications")
    .update({ magi_result: "needs_review", magi_started_at: new Date().toISOString(), magi_finished_at: null })
    .eq("id", applicationId)
    .is("magi_result", null)
    .not("magi_consent_at", "is", null)
    .select("id, video_path, media_type, video_duration_seconds")
    .maybeSingle();
  if (error) {
    console.error("[magi] 申請の取得に失敗", { applicationId }, error.message);
    return;
  }
  if (!app) {
    // 申請が無いか、同意が無いか、確認済み(または確認中)
    console.log("[magi] 確認の対象外(見つからない・同意なし・または確認済み)", { applicationId });
    return;
  }

  try {
    const { data: blob, error: downloadError } = await supabase.storage.from(BUCKET).download(app.video_path);
    if (downloadError || !blob) throw new Error(`ファイルの取得に失敗: ${downloadError?.message ?? "空"}`);
    const media = Buffer.from(await blob.arrayBuffer());

    const images =
      app.media_type === "video"
        ? await extractFrames(media, Number(app.video_duration_seconds), deadline)
        : [media];

    const models = magiModels();
    const provider = createProviderFromEnv();
    // 無料枠の見張り。呼ぶ口があるときだけ数える(数えられなければ見張りを飛ばす)
    const usage = provider ? await countRecentRequests(supabase, [models.A, models.B, models.C]) : null;
    const outcome = await runPipeline(images, { provider, models, deadline, usage });
    await saveResult(supabase, applicationId, outcome.result, outcome.rows);
    console.log("[magi] 確認結果", {
      applicationId,
      result: outcome.result,
      aiCalls: outcome.aiCalls,
      frameMs: outcome.frameMs,
      reasons: outcome.rows.filter((r) => r.reason || r.error).map((r) => `${r.reviewer}: ${r.error ?? r.reason}`),
    });
  } catch (err) {
    // 素材の取得・コマの抜き出しなどで止まった。AIには何も送っていない
    const message = err instanceof Error ? err.message : String(err);
    console.error("[magi] 確認中に例外", { applicationId }, message);
    await saveResult(supabase, applicationId, "error", [
      {
        reviewer: "redact",
        model: null,
        verdict: null,
        rules: [],
        reason: null,
        raw_json: null,
        latency_ms: null,
        error: message.slice(0, 1000),
      },
    ]);
  }
}

async function saveResult(
  supabase: ReturnType<typeof createServiceRoleClient>,
  applicationId: string,
  result: MagiResult,
  rows: ReviewRow[]
) {
  if (rows.length > 0) {
    const { error } = await supabase
      .from("ai_reviews")
      .insert(rows.map((r) => ({ ...r, application_id: applicationId })));
    if (error) console.error("[magi] ai_reviews の保存に失敗", { applicationId }, error.message);
  }
  // 結果と終わった時刻を同じ更新で書く(片方だけ残らないように)
  const { error } = await supabase
    .from("applications")
    .update({ magi_result: result, magi_finished_at: new Date().toISOString() })
    .eq("id", applicationId);
  if (error) console.error("[magi] magi_result の保存に失敗", { applicationId }, error.message);
}
