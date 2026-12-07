import { NextRequest, NextResponse } from "next/server";
import { requireAdmin } from "@/lib/adminAuth";
import { createServiceRoleClient } from "@/lib/supabase/server";
import { promoteQueued } from "@/lib/expireApplications";

// 表示中の申請を即座にローテーションから外す(データは削除しない)。
// トラブル発生時などに、学生会が完全削除より先に使う想定の緊急停止操作。
export async function POST(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const admin = await requireAdmin();
  if (!admin.ok) return admin.response;

  const { id } = await params;
  const supabase = createServiceRoleClient();

  // expired_at には操作時刻を記録する
  const { data: updated, error } = await supabase
    .from("applications")
    .update({ status: "expired", display_order: null, expired_at: new Date().toISOString() })
    .eq("id", id)
    .eq("status", "displaying")
    .select("id");

  if (error) {
    console.error("[suspend] 更新に失敗", id, error);
    return NextResponse.json({ error: "取り下げ処理に失敗しました。" }, { status: 500 });
  }
  if (!updated || updated.length === 0) {
    return NextResponse.json(
      { error: "この申請は表示中ではありません。画面を更新してください。" },
      { status: 409 }
    );
  }

  await promoteQueued(supabase);

  return NextResponse.json({ ok: true });
}
