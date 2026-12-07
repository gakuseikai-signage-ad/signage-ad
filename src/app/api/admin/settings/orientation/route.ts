import { NextRequest, NextResponse } from "next/server";
import { requireAdmin } from "@/lib/adminAuth";
import { createServiceRoleClient } from "@/lib/supabase/server";

export async function PUT(req: NextRequest) {
  const admin = await requireAdmin();
  if (!admin.ok) return admin.response;

  const body = await req.json().catch(() => null);
  const orientation =
    body && typeof body === "object" ? (body as { orientation?: unknown }).orientation : undefined;

  if (orientation !== "landscape" && orientation !== "portrait") {
    return NextResponse.json({ error: "不正な向きが指定されました。" }, { status: 400 });
  }

  const supabase = createServiceRoleClient();
  const { error } = await supabase
    .from("display_settings")
    .update({ orientation, updated_at: new Date().toISOString() })
    .eq("id", 1);

  if (error) {
    console.error("[orientation] 更新に失敗", error);
    return NextResponse.json({ error: "更新に失敗しました。" }, { status: 500 });
  }

  return NextResponse.json({ ok: true, orientation });
}
