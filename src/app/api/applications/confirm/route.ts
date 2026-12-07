import { NextRequest, NextResponse } from "next/server";
import { createServiceRoleClient } from "@/lib/supabase/server";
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
    let input;
    try {
      input = parseApplicationInput(body);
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
      // 移動失敗になる。同じアップロードの行が既にあれば、確定済みとして成功を返す
      if (err instanceof UploadError && (err.status === 400 || err.status === 500)) {
        if (await isAlreadyFinalized(supabase, incoming.uuid)) {
          return NextResponse.json({ ok: true, alreadySubmitted: true });
        }
      }
      throw err;
    }
    const { videoPath, mimeType } = finalized;
    const mediaType = mediaCategory(mimeType);

    const { error: insertError } = await supabase.from("applications").insert({
      applicant_name: input.applicantName,
      applicant_type: input.applicantType,
      applicant_email: input.applicantEmail,
      video_path: videoPath,
      video_duration_seconds: input.durationSeconds,
      media_type: mediaType,
      requested_display_days: input.requestedDisplayDays,
      status: "pending",
    });

    if (insertError) {
      console.error("[applications/confirm] 登録に失敗", insertError);
      const { error: removeError } = await supabase.storage.from(BUCKET).remove([videoPath]);
      if (removeError) console.error("[applications/confirm] ファイル削除に失敗", videoPath, removeError);
      return NextResponse.json({ error: "申請の登録に失敗しました。" }, { status: 500 });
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
