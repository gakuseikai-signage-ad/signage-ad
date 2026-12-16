import { NextRequest, NextResponse, after } from "next/server";
import { createServiceRoleClient } from "@/lib/supabase/server";
import { notifyDiscordNewApplication } from "@/lib/discordNotice";
import { readMagiMode } from "@/lib/magi/mode";
import { triggerMagiReview } from "@/lib/magi/trigger";
import { mediaCategory } from "@/lib/media";
import {
  BUCKET,
  UploadError,
  parseApplicationInput,
  parseIncomingPath,
  verifyAndFinalizeUpload,
} from "@/lib/uploads";

// 申請 ③: アップロード済みファイルの実サイズと先頭バイトを検証してから申請行を登録する。
// 不合格ならファイルを消して 4xx を返す。
export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => null);
  const supabase = createServiceRoleClient();

  try {
    const incoming = parseIncomingPath(
      body && typeof body === "object" ? (body as Record<string, unknown>).upload_path : undefined
    );
    const aiConsent =
      body !== null &&
      typeof body === "object" &&
      (body as Record<string, unknown>).ai_consent === true;
    let input;
    try {
      input = parseApplicationInput(body);
      const mode = await readMagiMode(supabase);
      if (mode !== "off" && !aiConsent) {
        throw new UploadError(
          "AIの確認への同意が必要です。ページを再読み込みして、もう一度お試しください。",
          400
        );
      }
    } catch (err) {
      // 入力が不正なら、アップロード済みのファイルも残さない
      const { error } = await supabase.storage.from(BUCKET).remove([incoming.path]);
      if (error) console.error("[applications/confirm] ファイル削除に失敗", incoming.path, error);
      throw err;
    }
    let finalized;
    try {
      finalized = await verifyAndFinalizeUpload(supabase, incoming, input);
    } catch (err) {
      // 二重送信: 先に届いた方が移動・登録を済ませていると、後の方は「ファイルが見つからない」か
      // 移動失敗になる。同じアップロードの行が既にあれば、確定済みとして成功を返す。
      // 先の方がまだ移動と登録の間にいると行が無いので、少し待ちながら見直す
      if (err instanceof UploadError && (err.status === 400 || err.status === 500)) {
        if (await waitForFinalized(supabase, incoming.uuid)) {
          return NextResponse.json({ ok: true, alreadySubmitted: true });
        }
      }
      throw err;
    }
    const { videoPath, mimeType } = finalized;
    const mediaType = mediaCategory(mimeType);

    const { data: inserted, error: insertError } = await supabase.from("applications").insert({
      applicant_name: input.applicantName,
      applicant_type: input.applicantType,
      applicant_email: input.applicantEmail,
      video_path: videoPath,
      video_duration_seconds: input.durationSeconds,
      media_type: mediaType,
      requested_display_days: input.requestedDisplayDays,
      status: "pending",
      ...(aiConsent ? { magi_consent_at: new Date().toISOString() } : {}),
    }).select("id").single();

    if (insertError) {
      console.error("[applications/confirm] 登録に失敗", insertError);
      // 一時的な失敗のことがあるので、ファイルは消さず incoming に戻し、フォームの再試行で確定できるようにする
      const { error: moveBackError } = await supabase.storage
        .from(BUCKET)
        .move(videoPath, incoming.path);
      if (moveBackError) {
        // 戻せなかったファイルは行が無く、incoming の掃除の対象にもならないので、手で消せるよう path を残す
        console.error(
          "[applications/confirm] incoming への戻しに失敗(孤立ファイル)",
          { videoPath, incomingPath: incoming.path },
          moveBackError
        );
      }
      return NextResponse.json({ error: "申請の登録に失敗しました。" }, { status: 500 });
    }

    // MAGI(AIの一次確認): 同意がある申請だけ、レスポンスのあとで別の関数に頼む。モードが off なら何もしない。
    // 失敗しても申請の受け付けには影響させない
    const applicationId = inserted?.id;
    // 学生会の Discord の連絡用チャンネルへ「承認待ちの申請が届いた」ことを知らせる(未設定なら何もしない)
    if (typeof applicationId === "string") {
      const requestUrl = req.url;
      after(() =>
        notifyDiscordNewApplication({
          applicationId,
          applicantType: input.applicantType,
          mediaType,
          requestedDisplayDays: input.requestedDisplayDays,
          requestUrl,
        })
      );
    }
    if (aiConsent && typeof applicationId === "string") {
      const requestUrl = req.url;
      after(() => triggerMagiReview(supabase, applicationId, requestUrl));
    }

    return NextResponse.json({ ok: true });
  } catch (err) {
    if (err instanceof UploadError) {
      return NextResponse.json({ error: err.message }, { status: err.status });
    }
    console.error("[applications/confirm] 予期しないエラー", err);
    return NextResponse.json({ error: "申請の登録に失敗しました。" }, { status: 500 });
  }
}

// 二重送信の見直し: 0.5秒間隔で計3秒ほど(最大7回)確定済みかを確認する。
// 検証(サイズ・先頭バイト・移動)の後に足されるので、関数の実行時間の上限を食わないよう短くとどめる
const FINALIZED_POLL_INTERVAL_MS = 500;
const FINALIZED_POLL_TOTAL_MS = 3000;

async function waitForFinalized(
  supabase: ReturnType<typeof createServiceRoleClient>,
  uuid: string
): Promise<boolean> {
  const deadline = Date.now() + FINALIZED_POLL_TOTAL_MS;
  for (;;) {
    if (await isAlreadyFinalized(supabase, uuid)) return true;
    if (Date.now() + FINALIZED_POLL_INTERVAL_MS > deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, FINALIZED_POLL_INTERVAL_MS));
  }
}

// 保存パスは <uuid>.<拡張子> なので、同じ uuid の行があれば確定済み。uuid は正規表現で検証済み
async function isAlreadyFinalized(
  supabase: ReturnType<typeof createServiceRoleClient>,
  uuid: string
): Promise<boolean> {
  const { data, error } = await supabase
    .from("applications")
    .select("id")
    .like("video_path", `${uuid}.%`)
    .limit(1);
  if (error) {
    console.error("[applications/confirm] 確定済みかの確認に失敗", error);
    return false;
  }
  return (data ?? []).length > 0;
}
