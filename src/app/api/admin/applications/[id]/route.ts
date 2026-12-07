import { NextRequest, NextResponse } from "next/server";
import { requireAdmin } from "@/lib/adminAuth";
import { createServiceRoleClient } from "@/lib/supabase/server";
import { promoteQueued } from "@/lib/expireApplications";

export async function DELETE(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const admin = await requireAdmin();
  if (!admin.ok) return admin.response;

  const { id } = await params;
  const supabase = createServiceRoleClient();

  // 行を先に消す。ファイル削除が失敗しても、表示や管理画面から参照されない孤立ファイルが残るだけで済む
  const { data: deleted, error: deleteError } = await supabase
    .from("applications")
    .delete()
    .eq("id", id)
    .select("video_path, status");

  if (deleteError) {
    console.error("[delete] 行の削除に失敗", id, deleteError);
    return NextResponse.json({ error: "削除処理に失敗しました。" }, { status: 500 });
  }
  const application = deleted?.[0];
  if (!application) {
    return NextResponse.json({ error: "申請が見つかりません。" }, { status: 404 });
  }

  const { error: storageError } = await supabase.storage
    .from("videos")
    .remove([application.video_path]);
  if (storageError) {
    console.error("[delete] ファイルの削除に失敗", application.video_path, storageError);
  }

  if (application.status === "displaying") {
    await promoteQueued(supabase);
  }

  return NextResponse.json({ ok: true, fileRemoved: !storageError });
}
