import { timingSafeEqual } from "node:crypto";
import { NextRequest, NextResponse, after } from "next/server";
import { REVIEW_DEADLINE_MS } from "@/lib/magi/config";
import { runMagiReview } from "@/lib/magi/run";

// MAGI の確認を動かす内部用の口。申請の確定(api/applications/confirm)からだけ呼ぶ。
// 合言葉(MAGI_INTERNAL_SECRET)を確かめたらすぐ 202 を返し、重い処理はレスポンスのあとで行う
// (呼び出し元の関数を長く待たせないため)。顔検出・OCR・ffmpeg はこの関数にだけ同梱する(next.config.ts)

export const runtime = "nodejs";
// 隠す処理(動画は4コマ)と AI の呼び出しが収まる長さ。after() の処理もこの上限で止まる
export const maxDuration = 180;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export async function POST(req: NextRequest) {
  // 締め切りは呼ばれた時点から数える(maxDuration もここから数えられるため)
  const deadline = Date.now() + REVIEW_DEADLINE_MS;
  const secret = process.env.MAGI_INTERNAL_SECRET?.trim();
  if (!secret || !secretMatches(req.headers.get("x-magi-secret"), secret)) {
    return NextResponse.json({ error: "認証が必要です。" }, { status: 401 });
  }

  const body = await req.json().catch(() => null);
  // 受け取るのは申請の id だけ(ファイルの場所などは DB から読む)
  const applicationId =
    body && typeof body === "object" ? (body as { application_id?: unknown }).application_id : undefined;
  if (typeof applicationId !== "string" || !UUID_PATTERN.test(applicationId)) {
    return NextResponse.json({ error: "申請の指定が不正です。" }, { status: 400 });
  }

  after(async () => {
    try {
      await runMagiReview(applicationId, deadline);
    } catch (err) {
      console.error("[magi] 確認の処理に失敗", { applicationId }, err);
    }
  });

  return NextResponse.json({ ok: true }, { status: 202 });
}

// 長さの違いも含めて、比べる時間が中身で変わらないようにする
function secretMatches(given: string | null, expected: string): boolean {
  if (!given) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  if (a.length !== b.length) {
    timingSafeEqual(b, b);
    return false;
  }
  return timingSafeEqual(a, b);
}
