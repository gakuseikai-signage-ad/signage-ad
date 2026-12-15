import { NextRequest, NextResponse } from "next/server";
import { createServiceRoleClient } from "@/lib/supabase/server";
import { readMagiMode } from "@/lib/magi/mode";
import { UploadError, createIncomingUpload, parseApplicationInput } from "@/lib/uploads";

// 署名付きURLの大量発行(Storage への放置ファイルの量産)を抑える、IP 単位の簡易レート制限。
// 学内は出口IPを共有していることが多いので緩めにし、署名付きURLを発行した要求だけを数える
// (入力検証で 400/413/415 を返した要求は数えない)。
// モジュール変数の Map なので、サーバーレス(Vercel)ではインスタンスごとの緩い制限にとどまる。
// 厳密な制限が要るなら Upstash 等の共有ストアに移す。
const RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000;
const RATE_LIMIT_MAX_REQUESTS = 30;
const RATE_LIMIT_MAX_KEYS = 5000; // メモリを食い続けないための上限
const requestLog = new Map<string, number[]>();

function clientIp(req: NextRequest): string {
  const forwarded = req.headers.get("x-forwarded-for");
  const first = forwarded?.split(",")[0]?.trim();
  return first || req.headers.get("x-real-ip")?.trim() || "unknown";
}

// 枠を使い切っていれば true(記録はしない)
function isRateLimited(ip: string, now: number): boolean {
  const since = now - RATE_LIMIT_WINDOW_MS;
  const recent = (requestLog.get(ip) ?? []).filter((t) => t > since);
  if (recent.length > 0) requestLog.set(ip, recent);
  else requestLog.delete(ip);
  return recent.length >= RATE_LIMIT_MAX_REQUESTS;
}

// 署名付きURLを発行した要求を1回として記録する
function recordIssued(ip: string, now: number) {
  const since = now - RATE_LIMIT_WINDOW_MS;
  const recent = (requestLog.get(ip) ?? []).filter((t) => t > since);
  recent.push(now);
  requestLog.delete(ip); // 挿入順を新しくし、古いキーから捨てられるようにする
  requestLog.set(ip, recent);
  if (requestLog.size > RATE_LIMIT_MAX_KEYS) {
    // 期限切れの記録を捨て、それでも多ければ古いキーから捨てる
    for (const [key, times] of requestLog) {
      if (times[times.length - 1] <= since) requestLog.delete(key);
    }
    for (const key of requestLog.keys()) {
      if (requestLog.size <= RATE_LIMIT_MAX_KEYS) break;
      requestLog.delete(key);
    }
  }
}

// 申請 ①: 入力を検証し、Supabase Storage へ直接アップロードするための署名付きURLを返す。
// ファイル本体はこの API を通らない(Vercel の本文上限 約4.5MB を避けるため)。
export async function POST(req: NextRequest) {
  const ip = clientIp(req);
  if (isRateLimited(ip, Date.now())) {
    return NextResponse.json(
      {
        error:
          "短い時間に申請の操作が続いたため、一時的に受付を止めています。10分ほど待ってから、もう一度お試しください。",
      },
      { status: 429 }
    );
  }

  const body = await req.json().catch(() => null);

  try {
    parseApplicationInput(body);
    const supabase = createServiceRoleClient();
    const aiConsent =
      body !== null &&
      typeof body === "object" &&
      (body as Record<string, unknown>).ai_consent === true;
    const mode = await readMagiMode(supabase);
    if (mode !== "off" && !aiConsent) {
      return NextResponse.json(
        { error: "AIの確認への同意が必要です。ページを再読み込みして、もう一度お試しください。" },
        { status: 400 }
      );
    }
    const { uploadPath, uploadUrl } = await createIncomingUpload(supabase);
    recordIssued(ip, Date.now());
    return NextResponse.json({ ok: true, uploadPath, uploadUrl });
  } catch (err) {
    if (err instanceof UploadError) {
      return NextResponse.json({ error: err.message }, { status: err.status });
    }
    console.error("[applications] 予期しないエラー", err);
    return NextResponse.json({ error: "申請の準備に失敗しました。" }, { status: 500 });
  }
}
