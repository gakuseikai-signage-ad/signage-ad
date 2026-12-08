import { NextRequest, NextResponse } from "next/server";
import { requireAdmin } from "@/lib/adminAuth";
import { createServiceRoleClient } from "@/lib/supabase/server";
import { discardHeldRejectionMails } from "@/lib/notify";
import { objectExists } from "@/lib/uploads";

const FILE_GONE =
  "却下した申請のファイルが残っていない(削除済み)ため、この却下は取り消せません。";
const CANNOT_UNDO =
  "却下メールが保留中でない(メール送信済み・ファイル削除済み、または送信中)ため、この却下は取り消せません。";

// 却下を取り消して、申請を未対応(pending)に戻す。
// 却下メールが保留中(未処理の held 行がある)の申請だけ。保留中はファイルを held/ に残しているので、そのまま審査し直せる
// (ファイルは held/ のパスのまま使う)。ファイルが無い(保留にするときに移せず消した等)ときは取り消さない。
// 先に保留メールを破棄してから申請を戻す(先に戻すと、その間にまとめ送信が始まって却下メールが届き得るため)。
// 破棄できる保留が無ければ(送信中・送信済み)取り消さない
export async function POST(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const admin = await requireAdmin();
  if (!admin.ok) return admin.response;

  const { id } = await params;
  const supabase = createServiceRoleClient();

  const { data: application, error: appError } = await supabase
    .from("applications")
    .select("status, video_path")
    .eq("id", id)
    .maybeSingle();
  if (appError) {
    console.error("[unreject] 申請の取得に失敗", id, appError);
    return NextResponse.json({ error: "却下の取り消しに失敗しました。" }, { status: 500 });
  }
  if (!application) {
    return NextResponse.json({ error: "申請が見つかりません。画面を更新してください。" }, { status: 409 });
  }
  if (application.status !== "rejected") {
    return NextResponse.json(
      { error: "この申請は却下の状態ではありません。画面を更新してください。" },
      { status: 409 }
    );
  }

  // ファイルが残っていなければ審査し直せないので取り消さない(破棄より先に確かめ、断るときに戻す物を作らない)
  const fileExists = application.video_path ? await objectExists(supabase, application.video_path) : false;
  if (fileExists === null) {
    return NextResponse.json(
      { error: "ファイルの有無を確認できませんでした。時間をおいて再度お試しください。" },
      { status: 500 }
    );
  }
  if (!fileExists) {
    return NextResponse.json({ error: FILE_GONE }, { status: 409 });
  }

  // 保留中の却下メールを破棄する(ファイルは消さない)。1件も破棄できなければ、ファイルが残っている保証がないので取り消さない
  const discardedIds = await discardHeldRejectionMails(supabase, id);
  if (discardedIds === null) {
    return NextResponse.json({ error: "保留中の却下メールを破棄できませんでした。" }, { status: 500 });
  }
  if (discardedIds.length === 0) {
    return NextResponse.json({ error: CANNOT_UNDO }, { status: 409 });
  }

  const { data: updated, error } = await supabase
    .from("applications")
    .update({ status: "pending", rejection_reason: null, reviewed_by: null, reviewed_at: null })
    .eq("id", id)
    .eq("status", "rejected")
    .select("id");
  if (error || !updated || updated.length === 0) {
    if (error) console.error("[unreject] 申請を未対応に戻せなかった", id, error);
    // 申請がまだ却下のままなら、破棄した保留を戻して、送る・破棄する・取り消すをやり直せるようにする。
    // 却下でなくなっていた(他の操作で変わった・消えた)、または状態を読めないときは戻さない
    // (戻すと、却下でない申請者へ却下メールが送られ得るため)
    const { data: current, error: rereadError } = await supabase
      .from("applications")
      .select("status")
      .eq("id", id)
      .maybeSingle();
    if (rereadError) console.error("[unreject] 申請の再取得に失敗", id, rereadError);
    const stillRejected = !rereadError && current?.status === "rejected";
    const { error: undoError } = stillRejected
      ? await supabase
          .from("notification_logs")
          .update({ resolution: null, resolved_at: null })
          .in("id", discardedIds)
          .eq("resolution", "discarded")
      : { error: null };
    if (undoError) console.error("[unreject] 破棄した保留メールを戻せなかった", id, undoError);
    if (!stillRejected || undoError) {
      return NextResponse.json(
        {
          error:
            "却下を取り消せませんでした。保留中の却下メールは破棄済みです。画面を更新して申請の状態を確認し、却下のままなら申請者へ手動で連絡してください。",
        },
        { status: 500 }
      );
    }
    return NextResponse.json(
      { error: "却下を取り消せませんでした。画面を更新して状態を確認してください。" },
      { status: error ? 500 : 409 }
    );
  }

  return NextResponse.json({ ok: true, discarded: discardedIds.length });
}
