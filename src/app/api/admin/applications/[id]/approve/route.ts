import { NextRequest, NextResponse } from "next/server";
import { requireAdmin } from "@/lib/adminAuth";
import { createServiceRoleClient } from "@/lib/supabase/server";
import { MAX_DISPLAY_SLOTS } from "@/lib/config";
import { countDisplaying, nextDisplayOrder } from "@/lib/expireApplications";
import { getDeadline } from "@/lib/expiry";
import { sendApprovalEmail } from "@/lib/mail";

export async function POST(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const admin = await requireAdmin();
  if (!admin.ok) return admin.response;

  const { id } = await params;
  const supabase = createServiceRoleClient();

  const displayingCount = await countDisplaying(supabase);
  if (displayingCount === null) {
    return NextResponse.json({ error: "表示中の件数を取得できませんでした。" }, { status: 500 });
  }
  const hasSlot = displayingCount < MAX_DISPLAY_SLOTS;
  const now = new Date();

  let update: Record<string, unknown>;
  if (hasSlot) {
    const nextOrder = await nextDisplayOrder(supabase);
    if (nextOrder === null) {
      return NextResponse.json({ error: "承認処理に失敗しました。" }, { status: 500 });
    }
    update = {
      status: "displaying",
      display_order: nextOrder,
      reviewed_by: admin.email,
      reviewed_at: now.toISOString(),
      displaying_started_at: now.toISOString(),
    };
  } else {
    update = {
      status: "queued",
      reviewed_by: admin.email,
      reviewed_at: now.toISOString(),
    };
  }

  // 未対応(pending)のものだけを更新し、二重承認や却下済みの承認を防ぐ
  const { data: updated, error } = await supabase
    .from("applications")
    .update(update)
    .eq("id", id)
    .eq("status", "pending")
    .select("id, applicant_name, applicant_email, requested_display_days");

  if (error) {
    console.error("[approve] 更新に失敗", id, error);
    return NextResponse.json({ error: "承認処理に失敗しました。" }, { status: 500 });
  }
  const application = updated?.[0];
  if (!application) {
    return NextResponse.json(
      { error: "この申請は既に処理済みか、見つかりません。画面を更新してください。" },
      { status: 409 }
    );
  }

  const mailSent = await sendApprovalEmail(
    application.applicant_email,
    application.applicant_name,
    hasSlot
      ? {
          status: "displaying",
          requestedDisplayDays: application.requested_display_days,
          endsAt: getDeadline(now.toISOString(), application.requested_display_days),
        }
      : { status: "queued", requestedDisplayDays: application.requested_display_days }
  );

  return NextResponse.json({ ok: true, status: hasSlot ? "displaying" : "queued", mailSent });
}
