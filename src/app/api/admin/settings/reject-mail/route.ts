import { NextRequest, NextResponse } from "next/server";
import { requireAdmin } from "@/lib/adminAuth";
import { createServiceRoleClient } from "@/lib/supabase/server";

// 却下メールを送るかどうかの切り替え。止めている間の却下メールは保留として記録される
export async function PUT(req: NextRequest) {
  const admin = await requireAdmin();
  if (!admin.ok) return admin.response;

  const body = await req.json().catch(() => null);
  const enabled =
    body && typeof body === "object" ? (body as { enabled?: unknown }).enabled : undefined;

  if (typeof enabled !== "boolean") {
    return NextResponse.json({ error: "不正な設定値が指定されました。" }, { status: 400 });
  }

  const supabase = createServiceRoleClient();
  const { error } = await supabase
    .from("display_settings")
    .update({ reject_mail_enabled: enabled, updated_at: new Date().toISOString() })
    .eq("id", 1);

  if (error) {
    console.error("[reject-mail] 更新に失敗", error);
    return NextResponse.json({ error: "更新に失敗しました。" }, { status: 500 });
  }

  return NextResponse.json({ ok: true, enabled });
}
