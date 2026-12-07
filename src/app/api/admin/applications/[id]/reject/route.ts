import { NextRequest, NextResponse } from "next/server";
import { requireAdmin } from "@/lib/adminAuth";
import { createServiceRoleClient } from "@/lib/supabase/server";
import { isRejectionReason, rejectionReasonLabel } from "@/lib/rejectionReasons";
import type { ContactInfo } from "@/lib/contactNotice";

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
    .select("id, applicant_name, applicant_email, requested_display_days, video_path");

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

  // 結果は自動メールで送らず、担当者が手で連絡する。管理画面が宛先と文面案を出すための情報を返す
  const contact: ContactInfo = {
    applicantName: application.applicant_name,
    applicantEmail: application.applicant_email,
    requestedDisplayDays: application.requested_display_days,
    result: "rejected",
    rejectionReason: rejectionReasonLabel(reason),
  };

  return NextResponse.json({ ok: true, contact, fileRemoved: !storageError });
}
