import type { createServiceRoleClient } from "@/lib/supabase/server";
import { QUOTA_SKIP_REASON } from "./quota";
import { currentAttemptReviews } from "./show";
import { magiStatus, type MagiStatus } from "./status";
import { DETECT_VERDICT, QR_VERDICT, REDACT_VERDICT, REVIEW_OK } from "./verdicts";

// MAGI 試行の集計(管理画面 /admin/magi)。
// 1回の問い合わせ(申請に判定の記録を埋め込む)で、期間内の確認済みの申請を最大 STATS_ROW_CAP 件だけ読み、ここで数える。
// 読む列は集計に要るものだけ(raw_json は読まない)

type SupabaseServiceClient = ReturnType<typeof createServiceRoleClient>;

// Supabase の API は既定で1回に1000行までしか返さないので、それに合わせる(超えたら画面で知らせる)
export const STATS_ROW_CAP = 1000;

export interface TrialReviewRow {
  reviewer: string;
  verdict: string | null;
  rules: string[] | null;
  error: string | null;
  created_at: string;
}

export interface TrialAppRow {
  id: string;
  applicant_name: string;
  status: string;
  magi_result: string | null;
  magi_started_at: string | null;
  magi_finished_at: string | null;
  created_at: string;
  ai_reviews: TrialReviewRow[] | null;
}

// 担当者の判断。承認したもの(表示中・待機中・期限切れ。取り下げたものも期限切れになる)/ 却下 / 未対応
export type HumanDecision = "approved" | "rejected" | "pending";

export function humanDecision(status: string): HumanDecision {
  if (status === "rejected") return "rejected";
  if (status === "displaying" || status === "queued" || status === "expired") return "approved";
  return "pending";
}

export type CrossTable = Record<MagiStatus, Record<HumanDecision, number>>;

export interface TrialStats {
  reviewed: number;
  byStatus: Record<MagiStatus, number>;
  cross: CrossTable;
  // 全員問題なしだったのに担当者が却下した件数(見逃し)
  missed: number;
  // 要確認だったのに担当者が承認した件数
  needsReviewApproved: number;
  // 要確認になった理由の内訳(1件に複数の理由があれば、それぞれ1件と数える)
  reasons: [string, number][];
  // 内訳に入れなかった未対応の申請の件数(判定を表示のとき以外)
  pendingHidden: number;
  // 途中で止まった未対応の申請(やり直し用)
  interruptedPending: { id: string; applicantName: string; createdAt: string }[];
}

const STATUSES: MagiStatus[] = ["clear", "needs_review", "error", "interrupted", "running", "unchecked"];

const FOUND_LABEL: Record<string, string> = {
  instruction: "AIへの指示らしい文",
  phone: "電話番号",
  address: "住所",
  url: "URL",
  qr: "QRコード",
};

// AI を呼べなかった・失敗した理由をまとめる
function aiErrorCategory(error: string): string {
  if (error.startsWith(QUOTA_SKIP_REASON)) return "AI: 無料枠の上限に近いため呼ばなかった";
  if (error.includes("429")) return "AI: 429(回数の上限)";
  if (error.startsWith("締め切り")) return "AI: 時間が足りず呼ばなかった";
  if (error.includes("GEMINI_API_KEY")) return "AI: キー未設定で呼ばなかった";
  if (error.startsWith("返事を読めません")) return "AI: 返事を読めなかった";
  if (error.includes("時間切れ")) return "AI: 時間切れ";
  return "AI: 呼び出しに失敗(その他)";
}

// 1件の申請が要確認になった理由(重複なし)
export function needsReviewReasons(reviews: TrialReviewRow[]): string[] {
  const out = new Set<string>();
  for (const r of reviews) {
    if (r.reviewer === "redact") {
      if (r.error) out.add("素材の準備で止まった");
      else if (r.verdict === REDACT_VERDICT.human) out.add("個人情報を隠しきれない(AIに送らず)");
    } else if (r.reviewer === "qr") {
      if (r.verdict === QR_VERDICT.blocked) out.add("許可リスト外のQRコード");
    } else if (r.reviewer === "A" || r.reviewer === "B") {
      if (r.error) out.add(aiErrorCategory(r.error));
      else if (r.verdict !== REVIEW_OK || (r.rules ?? []).length > 0) {
        const rules = r.rules ?? [];
        if (rules.length === 0) out.add(`判定${r.reviewer}: 要確認(基準の指定なし)`);
        for (const rule of rules) out.add(`判定${r.reviewer}: ${rule}`);
      }
    } else if (r.reviewer === "C") {
      if (r.error) out.add(aiErrorCategory(r.error));
      else if (r.verdict === DETECT_VERDICT.found) {
        for (const k of r.rules ?? []) out.add(`点検C: ${FOUND_LABEL[k] ?? k}`);
      }
    }
  }
  return [...out];
}

// breakdownPending が false(記録だけ・停止のとき)は、未対応の申請の結果を内訳に入れない
// (担当者がこれから判断する申請の AI の結果が、集計の画面から読み取れないように)。途中で止まったことだけは出す
export function aggregateTrial(
  rows: TrialAppRow[],
  now: number = Date.now(),
  breakdownPending = true
): TrialStats {
  const byStatus = Object.fromEntries(STATUSES.map((s) => [s, 0])) as Record<MagiStatus, number>;
  const cross = Object.fromEntries(
    STATUSES.map((s) => [s, { approved: 0, rejected: 0, pending: 0 }])
  ) as CrossTable;
  const reasonCounts = new Map<string, number>();
  const interruptedPending: TrialStats["interruptedPending"] = [];
  let reviewed = 0;
  let missed = 0;
  let needsReviewApproved = 0;
  let pendingHidden = 0;

  for (const row of rows) {
    const all = row.ai_reviews ?? [];
    const status = magiStatus(row, all.length, now);
    if (status === "unchecked") continue;
    const decision = humanDecision(row.status);
    if (status === "interrupted" && decision === "pending") {
      interruptedPending.push({ id: row.id, applicantName: row.applicant_name, createdAt: row.created_at });
    }
    reviewed++;
    if (decision === "pending" && !breakdownPending) {
      pendingHidden++;
      continue;
    }
    byStatus[status]++;
    cross[status][decision]++;
    if (status === "clear" && decision === "rejected") missed++;
    if (status === "needs_review" && decision === "approved") needsReviewApproved++;
    if (status === "needs_review") {
      for (const reason of needsReviewReasons(currentAttemptReviews(row, all))) {
        reasonCounts.set(reason, (reasonCounts.get(reason) ?? 0) + 1);
      }
    }
  }

  const reasons = [...reasonCounts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  return { reviewed, byStatus, cross, missed, needsReviewApproved, reasons, pendingHidden, interruptedPending };
}

// days が null なら全期間。申請の日時で区切る。読めなければ null
export async function loadTrialRows(
  supabase: SupabaseServiceClient,
  days: number | null,
  now: number = Date.now()
): Promise<{ rows: TrialAppRow[]; capped: boolean } | null> {
  let query = supabase
    .from("applications")
    .select(
      "id, applicant_name, status, magi_result, magi_started_at, magi_finished_at, created_at, ai_reviews(reviewer, verdict, rules, error, created_at)"
    )
    .not("magi_result", "is", null)
    .order("created_at", { ascending: false })
    .limit(STATS_ROW_CAP);
  if (days !== null) query = query.gte("created_at", new Date(now - days * 86_400_000).toISOString());
  const { data, error } = await query;
  if (error) {
    console.error("[magi-stats] 集計の取得に失敗", error.message);
    return null;
  }
  const rows = (data ?? []) as TrialAppRow[];
  return { rows, capped: rows.length >= STATS_ROW_CAP };
}
