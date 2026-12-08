import { NextRequest, NextResponse } from "next/server";
import { requireAdmin } from "@/lib/adminAuth";
import { createServiceRoleClient } from "@/lib/supabase/server";
import type { ContactInfo } from "@/lib/contactNotice";
import { notifyApplicant, shouldHoldRejectionMail } from "@/lib/notify";
import { moveObject, newHeldPath, removeObject } from "@/lib/uploads";
import { MAX_REJECTION_REASON_LENGTH } from "@/lib/rejectionReasons";

// 申請者へのメール送信(notify.ts で約15秒が上限)を待つため、実行時間を延ばす
export const maxDuration = 30;

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const admin = await requireAdmin();
  if (!admin.ok) return admin.response;

  const { id } = await params;
  const body = await req.json().catch(() => null);
  const rawReason =
    body && typeof body === "object" ? (body as { reason?: unknown }).reason : undefined;
  const reason = typeof rawReason === "string" ? rawReason.trim() : "";

  if (!reason) {
    return NextResponse.json({ error: "却下理由を入力してください。" }, { status: 400 });
  }
  if (reason.length > MAX_REJECTION_REASON_LENGTH) {
    return NextResponse.json(
      { error: `却下理由は${MAX_REJECTION_REASON_LENGTH}文字以内で入力してください。` },
      { status: 400 }
    );
  }

  const supabase = createServiceRoleClient();

  // 未対応(pending)のものだけを却下する。行は残す。ファイルは、メールを送るなら消し、保留するなら held/ へ移して残す。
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

  const contact: ContactInfo = {
    applicantName: application.applicant_name,
    applicantEmail: application.applicant_email,
    requestedDisplayDays: application.requested_display_days,
    result: "rejected",
    rejectionReason: reason,
  };
  const mailInput = {
    applicationId: application.id,
    kind: "rejected" as const,
    to: application.applicant_email,
    applicantName: application.applicant_name,
    requestedDisplayDays: application.requested_display_days,
    reason,
  };

  // 却下メールを保留にするか送るかを先に決め、ファイルの扱いとメールの両方に同じ判断を使う
  // (途中で設定が切り替わっても、保留したのにファイルが無い・送ったのにファイルが残る、を起こさないため)
  const hold = await shouldHoldRejectionMail(supabase, application.applicant_email);

  if (!hold) {
    // 却下した動画・画像は公開バケットに残さない。メールより先に消す。失敗しても却下自体は成立させる。
    // 送れなくても却下は取り消さない。送れなかったときの手動連絡用に contact も返す
    const fileRemoved = await removeObject(supabase, application.video_path);
    const mail = await notifyApplicant(supabase, mailInput, { holdRejection: false });
    return NextResponse.json({ ok: true, contact, mail, fileRemoved });
  }

  // 保留する: 却下の取り消しに備えてファイルを残すが、申請者が知り得る公開URL(<uuid>.<拡張子>)からは外し、
  // 推測できない held/ のパスへ移す。保留が片付いた(送った・破棄した)ときに notify.ts の removeFileOfResolvedRejection で消す
  const moved = await moveRejectedFileToHeld(supabase, application.id, application.video_path);

  const mail = await notifyApplicant(supabase, mailInput, { holdRejection: true });
  if (mail.status !== "held") {
    // 保留の記録を残せなかった(手動連絡に回る)。後で片付ける保留が無いので、ファイルはここで消す
    // (記録が実は書けていた場合も、取り消しはファイルが無いことを確かめて断る)
    const fileRemoved = moved.heldPath ? await removeObject(supabase, moved.heldPath) : moved.removed;
    return NextResponse.json({ ok: true, contact, mail, fileRemoved });
  }
  if (!moved.heldPath) {
    // ファイルを移せず消した。メールは保留したが、この却下は取り消せない(取り消しはファイルの有無を確かめて断る)
    return NextResponse.json({ ok: true, contact, mail, fileRemoved: moved.removed, fileKept: false });
  }
  return NextResponse.json({ ok: true, contact, mail, fileRemoved: false, fileKept: true });
}

// 却下した申請のファイルを held/ へ移し、video_path を付け替える。移した先のパス(heldPath)を返す。
// 移せなかったときは公開URLに残さないようファイルを消し、heldPath: null を返す(この却下は取り消せなくなる)。
// removed は、そのときファイルを消せたか
async function moveRejectedFileToHeld(
  supabase: ReturnType<typeof createServiceRoleClient>,
  applicationId: string,
  currentPath: string
): Promise<{ heldPath: string | null; removed: boolean }> {
  const heldPath = newHeldPath(currentPath);
  if (!(await moveObject(supabase, currentPath, heldPath))) {
    return { heldPath: null, removed: await removeObject(supabase, currentPath) };
  }

  const { data: updated, error } = await supabase
    .from("applications")
    .update({ video_path: heldPath })
    .eq("id", applicationId)
    .eq("status", "rejected")
    .eq("video_path", currentPath)
    .select("id");
  if (!error && updated && updated.length > 0) return { heldPath, removed: false };

  // 付け替えを記録できなかった(申請が消された等)。移したファイルは消す
  // (video_path は元のパスのままで、そこにファイルは無いので、取り消しはファイルが無いことを確かめて断る)
  console.error("[reject] ファイルの移動先を記録できなかった", applicationId, error);
  return { heldPath: null, removed: await removeObject(supabase, heldPath) };
}
