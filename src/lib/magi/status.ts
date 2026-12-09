import { MAGI_STALE_MS, type MagiResult } from "./config";

// 申請ごとの MAGI の状態。applications の列(と判定の行の数)から決める。DB には持たない
// unchecked: まだ確認していない / running: 確認中 / interrupted: 確認が途中で止まった
export type MagiStatus = "unchecked" | "running" | "interrupted" | MagiResult;

export const MAGI_STATUS_LABEL: Record<MagiStatus, string> = {
  clear: "問題なし",
  needs_review: "要確認",
  error: "確認できず(エラー)",
  interrupted: "途中で止まった",
  running: "確認中",
  unchecked: "未確認",
};

export interface MagiProgressRow {
  magi_result: string | null;
  magi_started_at: string | null;
  magi_finished_at: string | null;
}

// reviewRowCount はその申請の ai_reviews の行数(分からなければ null)。
// 0.6.0 より前の行(始めた時刻が無い)は、要確認なのに判定の行が0件なら途中で止まったものとみなす
export function magiStatus(row: MagiProgressRow, reviewRowCount: number | null, now: number = Date.now()): MagiStatus {
  const result = row.magi_result as MagiResult | null;
  if (result === null) return "unchecked";
  if (row.magi_finished_at) return result;
  if (row.magi_started_at) {
    const started = Date.parse(row.magi_started_at);
    if (Number.isFinite(started) && now - started <= MAGI_STALE_MS) return "running";
    return "interrupted";
  }
  if (result === "needs_review" && reviewRowCount === 0) return "interrupted";
  return result;
}

// 「AIの確認をやり直す」を出してよい状態
export function canRerunMagi(status: MagiStatus): boolean {
  return status === "interrupted" || status === "unchecked";
}
