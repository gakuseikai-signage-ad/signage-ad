import { NextRequest, NextResponse } from "next/server";
import { requireAdmin } from "@/lib/adminAuth";
import { createServiceRoleClient } from "@/lib/supabase/server";
import { discardHeldRejectionMailsByIds } from "@/lib/notify";
import { MAX_HELD_IDS_PER_REQUEST, parseHeldIds } from "@/lib/heldMailIds";

// 破棄のあと、片付いた申請のファイルを消すため(1件ずつ申請・保留の確認とストレージ削除がある)、実行時間を延ばす
export const maxDuration = 60;

// 画面に出ていた保留中の却下メール(ids)を破棄する(送らない。記録は resolution = discarded で残る)。
// 画面を開いた後に増えた保留分は、確認していないので触らない
export async function POST(req: NextRequest) {
  const admin = await requireAdmin();
  if (!admin.ok) return admin.response;

  const ids = parseHeldIds(await req.json().catch(() => null));
  if (!ids) {
    return NextResponse.json(
      { error: `破棄するメールの指定が正しくありません(1〜${MAX_HELD_IDS_PER_REQUEST}件)。` },
      { status: 400 }
    );
  }

  const supabase = createServiceRoleClient();
  const discarded = await discardHeldRejectionMailsByIds(supabase, ids);
  if (discarded === null) {
    return NextResponse.json({ error: "保留中のメールを破棄できませんでした。" }, { status: 500 });
  }
  return NextResponse.json({ ok: true, discarded });
}
