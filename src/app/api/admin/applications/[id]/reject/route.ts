import { NextRequest, NextResponse } from "next/server";
import { requireAdmin } from "@/lib/adminAuth";
import { createServiceRoleClient } from "@/lib/supabase/server";
import { sendRejectionEmail } from "@/lib/mail";
import { isRejectionReason } from "@/lib/rejectionReasons";

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const admin = await requireAdmin();
  if (!admin.ok) return admin.response;

  const { id } = await params;
  const body = await req.json().catch(() => null);
  const reason = body && typeof body === "object" ? (body as { reason?: unknown }).reason : undefined;

  if (!isRejectionReason(reason)) {
    return NextResponse.json({ error: "却下理由を選択してください。" }, { status: 400 });
  }

  const supabase = createServiceRoleClient();

  // 未対応(pending)のものだけを却下する。行は残し、ファイルだけ後で消す。
  const { data: updated, error } = await supabase
    .from("applications")
    .update({
      status: "rejected",
      rejection_reason: reason,
      reviewed_by: admin.email,
      reviewed_at: new Date().toISOString(),
    })
    .eq("id", id)
    .eq("status", "pending")
    .select("id, applicant_name, applicant_email, video_path");

  if (error) {
    console.error("[reject] 更新に失敗", id, error);
    return NextResponse.json({ error: "却下処理に失敗しました。" }, { status: 500 });
  }
  const application = updated?.[0];
  if (!application) {
    return NextResponse.json(
      { error: "この申請は既に処理済みか、見つかりません。画面を更新してください。" },
      { status: 409 }
    );
  }

  // 却下した動画・画像は公開バケットに残さない。失敗しても却下自体は成立させる。
  const { error: storageError } = await supabase.storage
    .from("videos")
    .remove([application.video_path]);
  if (storageError) {
    console.error("[reject] ファイル削除に失敗", application.video_path, storageError);
  }

  const mailSent = await sendRejectionEmail(
    application.applicant_email,
    application.applicant_name,
    reason
  );

  return NextResponse.json({ ok: true, mailSent, fileRemoved: !storageError });
}
