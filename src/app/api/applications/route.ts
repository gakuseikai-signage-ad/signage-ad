import { NextRequest, NextResponse } from "next/server";
import { createServiceRoleClient } from "@/lib/supabase/server";
import { UploadError, createIncomingUpload, parseApplicationInput } from "@/lib/uploads";

// 申請 ①: 入力を検証し、Supabase Storage へ直接アップロードするための署名付きURLを返す。
// ファイル本体はこの API を通らない(Vercel の本文上限 約4.5MB を避けるため)。
export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => null);

  try {
    parseApplicationInput(body);
    const supabase = createServiceRoleClient();
    const { uploadPath, uploadUrl } = await createIncomingUpload(supabase);
    return NextResponse.json({ ok: true, uploadPath, uploadUrl });
  } catch (err) {
    if (err instanceof UploadError) {
      return NextResponse.json({ error: err.message }, { status: err.status });
    }
    console.error("[applications] 予期しないエラー", err);
    return NextResponse.json({ error: "申請の準備に失敗しました。" }, { status: 500 });
  }
}
