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
    const { videoPath, mimeType } = await verifyAndFinalizeUpload(supabase, incoming, input);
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
