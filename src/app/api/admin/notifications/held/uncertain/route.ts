import { NextRequest, NextResponse } from "next/server";
import { requireAdmin } from "@/lib/adminAuth";
import { createServiceRoleClient } from "@/lib/supabase/server";
import {
  discardUncertainHeldMail,
  requeueUncertainHeldMail,
  sendHeldRejectionMails,
} from "@/lib/notify";
import { isUuid } from "@/lib/heldMailIds";

// 送り直すときは1通送るため、送信の上限(約15秒)を見込んで延ばす
export const maxDuration = 60;

// 「送信できたか不明(要確認)」の保留メール1件を、送り直す(resend)か破棄する(discard)
export async function POST(req: NextRequest) {
  const admin = await requireAdmin();
  if (!admin.ok) return admin.response;

  const body = await req.json().catch(() => null);
  const id = body && typeof body === "object" ? (body as { id?: unknown }).id : undefined;
  const action = body && typeof body === "object" ? (body as { action?: unknown }).action : undefined;
  if (!isUuid(id) || (action !== "resend" && action !== "discard")) {
    return NextResponse.json({ error: "操作の指定が正しくありません。" }, { status: 400 });
  }

  const supabase = createServiceRoleClient();
  const changed =
    action === "discard"
      ? await discardUncertainHeldMail(supabase, id)
      : await requeueUncertainHeldMail(supabase, id);
  if (changed === null) {
    return NextResponse.json({ error: "保留中のメールを更新できませんでした。" }, { status: 500 });
  }
  if (!changed) {
    return NextResponse.json(
      { error: "このメールは既に処理されたか、まだ送信中の可能性があります。画面を更新してください。" },
      { status: 409 }
    );
  }
  if (action === "discard") return NextResponse.json({ ok: true, discarded: 1 });

  const summary = await sendHeldRejectionMails(supabase, [id]);
  return NextResponse.json({ ok: !summary.error, ...summary });
}
