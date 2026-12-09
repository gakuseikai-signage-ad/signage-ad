import { NextRequest, NextResponse } from "next/server";
import { requireAdmin } from "@/lib/adminAuth";
import { createServiceRoleClient } from "@/lib/supabase/server";
import { MAGI_ENABLED_MODES, isMagiMode } from "@/lib/magi/config";

// MAGI(AIの一次確認)のモードの切り替え。今の段階で選べるのは off(停止)・log_only(記録だけ)・show(判定を表示)。
// auto(自動承認)は試行の結果を見て有効にするまで受け付けない
export async function PUT(req: NextRequest) {
  const admin = await requireAdmin();
  if (!admin.ok) return admin.response;

  const body = await req.json().catch(() => null);
  const mode = body && typeof body === "object" ? (body as { mode?: unknown }).mode : undefined;

  if (!isMagiMode(mode)) {
    return NextResponse.json({ error: "不正な設定値が指定されました。" }, { status: 400 });
  }
  if (!MAGI_ENABLED_MODES.includes(mode)) {
    return NextResponse.json({ error: "このモードは今は選べません(自動承認は試行の結果を見てから有効にします)。" }, { status: 400 });
  }

  const supabase = createServiceRoleClient();
  const { error } = await supabase
    .from("display_settings")
    .update({ magi_mode: mode, updated_at: new Date().toISOString() })
    .eq("id", 1);

  if (error) {
    console.error("[magi-mode] 更新に失敗", error);
    return NextResponse.json({ error: "更新に失敗しました。" }, { status: 500 });
  }

  return NextResponse.json({ ok: true, mode });
}
