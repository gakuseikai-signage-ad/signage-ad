import { NextRequest, NextResponse } from "next/server";
import { requireAdmin } from "@/lib/adminAuth";
import { createServiceRoleClient } from "@/lib/supabase/server";
import { MAX_DISPLAY_SLOTS } from "@/lib/config";
import { countDisplaying, nextDisplayOrder } from "@/lib/expireApplications";
import { formatDate, getDeadline } from "@/lib/expiry";
import type { ContactInfo } from "@/lib/contactNotice";
import { notifyApplicant } from "@/lib/notify";

// 申請者へのメール送信(notify.ts で約15秒が上限)を待つため、実行時間を延ばす
export const maxDuration = 30;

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

  // 承認の確定後に申請者へメールで知らせる。送れなくても承認は取り消さない。
  // 送れなかったときに管理画面が手動連絡用の宛先と文面を出せるよう、contact も返す
  const base = {
    applicantName: application.applicant_name,
    applicantEmail: application.applicant_email,
    requestedDisplayDays: application.requested_display_days,
  };
  const endsAt = getDeadline(now.toISOString(), application.requested_display_days);
  const contact: ContactInfo = hasSlot
    ? { ...base, result: "displaying", endsAt: formatDate(endsAt) }
    : { ...base, result: "queued" };

  const mail = await notifyApplicant(supabase, {
    applicationId: application.id,
    kind: "approved",
    to: application.applicant_email,
    applicantName: application.applicant_name,
    requestedDisplayDays: application.requested_display_days,
    ...(hasSlot ? { status: "displaying" as const, endsAt } : { status: "queued" as const }),
  });

  return NextResponse.json({ ok: true, status: hasSlot ? "displaying" : "queued", contact, mail });
}
