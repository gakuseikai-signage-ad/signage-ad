import { NextRequest, NextResponse } from "next/server";
import { requireAdmin } from "@/lib/adminAuth";
import { createServiceRoleClient } from "@/lib/supabase/server";
import { sendHeldRejectionMails } from "@/lib/notify";
import { MAX_HELD_IDS_PER_REQUEST, parseHeldIds } from "@/lib/heldMailIds";

// 1回の呼び出しでは notify.ts の時間の目安(約35秒)を過ぎたら新しい送信を始めない。
// 1通の上限(約15秒)と記録の更新を見込んで実行時間を60秒にする。残りは画面側が続けて呼ぶ
export const maxDuration = 60;

// 画面に出ていた保留中の却下メール(ids)を送る(申請が却下のままでないものは破棄する)
export async function POST(req: NextRequest) {
  const admin = await requireAdmin();
  if (!admin.ok) return admin.response;

  const ids = parseHeldIds(await req.json().catch(() => null));
  if (!ids) {
    return NextResponse.json(
      { error: `送るメールの指定が正しくありません(1〜${MAX_HELD_IDS_PER_REQUEST}件)。` },
      { status: 400 }
    );
  }

  const supabase = createServiceRoleClient();
  const summary = await sendHeldRejectionMails(supabase, ids);
  return NextResponse.json({ ok: !summary.error, ...summary });
}
