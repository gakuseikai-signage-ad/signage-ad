import type { createServiceRoleClient } from "@/lib/supabase/server";
import { DETECT_VERDICT, QR_VERDICT, REDACT_VERDICT, REVIEW_OK } from "./verdicts";
import { MAGI_STATUS_LABEL, canRerunMagi, magiStatus, type MagiProgressRow, type MagiStatus } from "./status";

// 「判定を表示」(show)のときだけ、管理画面の未対応の申請に出す MAGI の結果を作る。
// 画面へ渡すのは表示用の短い文だけ(raw_json は読まない。点検C の raw_json には URL の全文が入るため)

type SupabaseServiceClient = ReturnType<typeof createServiceRoleClient>;

export interface MagiReviewSummaryRow {
  reviewer: string;
  verdict: string | null;
  rules: string[] | null;
  reason: string | null;
  error: string | null;
  created_at: string;
}

export interface MagiCard {
  status: MagiStatus;
  label: string;
  // 担当者に見せる理由(1行ずつ)
  items: string[];
  canRerun: boolean;
}

// 点検C が見つけたものの呼び名
const FOUND_LABEL: Record<string, string> = {
  instruction: "AIへの指示らしい文",
  phone: "電話番号",
  address: "住所",
  url: "URL",
  qr: "QRコード",
};

const REVIEWER_LABEL: Record<string, string> = { A: "判定A", B: "判定B", C: "点検C" };

// 前の確認の記録が残っていても(やり直したとき)、今回の確認の行だけを使う。
// 始めた時刻はアプリ、記録の時刻は DB の時計なので、少し余裕を見る
const CLOCK_SLACK_MS = 60_000;

function short(text: string, max = 120): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

// 今回の確認の記録だけを返す
export function currentAttemptReviews<T extends { created_at: string }>(row: MagiProgressRow, reviews: T[]): T[] {
  const started = row.magi_started_at ? Date.parse(row.magi_started_at) : NaN;
  return Number.isFinite(started)
    ? reviews.filter((r) => Date.parse(r.created_at) >= started - CLOCK_SLACK_MS)
    : reviews;
}

export function buildMagiCard(
  row: MagiProgressRow,
  reviews: MagiReviewSummaryRow[],
  now: number = Date.now()
): MagiCard {
  const current = currentAttemptReviews(row, reviews);
  const status = magiStatus(row, reviews.length, now);
  const items: string[] = [];

  if (status === "clear" || status === "needs_review" || status === "error") {
    for (const r of current) {
      if (r.reviewer === "redact") {
        if (r.error) items.push(`素材の準備で止まった: ${short(r.error)}`);
        else if (r.verdict === REDACT_VERDICT.human)
          items.push(`個人情報を隠しきれないためAIに送らなかった${r.reason ? `: ${short(r.reason)}` : ""}`);
      } else if (r.reviewer === "qr") {
        if (r.verdict === QR_VERDICT.blocked) items.push(r.reason ?? "許可リスト外のQRコード");
      } else if (r.reviewer === "A" || r.reviewer === "B") {
        const who = REVIEWER_LABEL[r.reviewer];
        const rules = (r.rules ?? []).join("・");
        if (r.error) items.push(`${who}: 結果なし(${short(r.error)})`);
        else if (r.verdict !== REVIEW_OK || rules)
          items.push(`${who}: ${r.verdict ?? "?"}${rules ? ` ${rules}` : ""}${r.reason ? ` — ${short(r.reason)}` : ""}`);
      } else if (r.reviewer === "C") {
        if (r.error) items.push(`点検C: 結果なし(${short(r.error)})`);
        else if (r.verdict === DETECT_VERDICT.found) {
          const found = (r.rules ?? []).map((k) => FOUND_LABEL[k] ?? k).join("・");
          items.push(`点検C: ${found} が見つかったため担当者の確認へ`);
        }
      }
    }
  }
  if (status === "interrupted") items.push("確認が途中で止まりました(判定は出ていません)");

  return { status, label: MAGI_STATUS_LABEL[status], items, canRerun: canRerunMagi(status) };
}

// 未対応の申請ぶんをまとめて読む(1回の問い合わせ。判定の記録は埋め込みで取る)。読めなければ null
export async function loadPendingMagiCards(
  supabase: SupabaseServiceClient
): Promise<Record<string, MagiCard> | null> {
  const { data, error } = await supabase
    .from("applications")
    .select(
      "id, magi_result, magi_started_at, magi_finished_at, ai_reviews(reviewer, verdict, rules, reason, error, created_at)"
    )
    .eq("status", "pending");
  if (error) {
    console.error("[admin] MAGI の結果の取得に失敗", error.message);
    return null;
  }
  const now = Date.now();
  const out: Record<string, MagiCard> = {};
  for (const row of data ?? []) {
    const reviews = (row.ai_reviews ?? []) as MagiReviewSummaryRow[];
    out[row.id] = buildMagiCard(row, reviews, now);
  }
  return out;
}
