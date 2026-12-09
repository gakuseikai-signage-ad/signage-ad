import {
  AI_MIN_REMAINING_MS,
  REDACT_BUDGET_MS,
  REVIEW_DEADLINE_MS,
  type MagiResult,
  type MagiReviewer,
} from "./config";
import {
  DETECT_PROMPT,
  DETECT_SCHEMA,
  REVIEW_PROMPT,
  REVIEW_SCHEMA,
  parseDetectAnswer,
  parseReviewAnswer,
} from "./prompts";
import type { AiReviewerId, MagiProvider } from "./provider";
import { QUOTA_SKIP_REASON, checkQuota, type UsageByModel } from "./quota";
import { redactImage, type RedactResult } from "./redact";
import { DETECT_VERDICT, QR_VERDICT, REDACT_VERDICT, REVIEW_OK } from "./verdicts";

// MAGI の本体(DB には触らない)。画像(動画なら抜き出したコマ)を受け取り、
// ①必ず先に隠す(QRコードの照合と黒塗りもここ) ②隠しきれなければAIを呼ばずに要確認
// ③判定A・B・点検Cを同時に呼ぶ ④まとめる

// 記録の verdict の値は verdicts.ts(管理画面からも読むため、重い部品を読まない別のファイルに置く)
export { DETECT_VERDICT, QR_VERDICT, REDACT_VERDICT, REVIEW_OK };

// ai_reviews の1行(application_id は保存する側で足す)
export interface ReviewRow {
  reviewer: MagiReviewer;
  model: string | null;
  verdict: string | null;
  rules: string[];
  reason: string | null;
  raw_json: unknown;
  latency_ms: number | null;
  error: string | null;
}

export interface PipelineResult {
  result: MagiResult;
  rows: ReviewRow[];
  // AIを呼んだ回数(隠しきれなかったときは 0 であること)
  aiCalls: number;
  // 隠す処理のコマごとの時間(ミリ秒)
  frameMs: number[];
}

export interface PipelineOptions {
  provider: MagiProvider | null;
  models: { A: string; B: string; C: string };
  // 隠す処理全体の時間の上限(ミリ秒)
  redactBudgetMs?: number;
  // 確認全体の締め切り(Date.now() の値)。無ければ今から REVIEW_DEADLINE_MS 後。
  // 隠す処理と AI の呼び出しをこの中に収め、AI の前に時間が足りなければ呼ばずに要確認で終える
  deadline?: number;
  // 直近24時間にモデルごとに呼んだ回数(無料枠の見張り)。無い・数えられなかったときは見張りを飛ばす
  usage?: UsageByModel | null;
  // モデルごとの1日の上限(確認用に差し替えられるように)。無ければ config の値
  limitFor?: (model: string) => number;
}

// images は元の画像(PNG / JPEG / WebP)。1枚以上
export async function runPipeline(images: Buffer[], opts: PipelineOptions): Promise<PipelineResult> {
  const rows: ReviewRow[] = [];
  const frameMs: number[] = [];
  let aiCalls = 0;
  const deadline = opts.deadline ?? Date.now() + REVIEW_DEADLINE_MS;
  // 隠す処理は、AI のための時間を残したうえで締め切りに収める
  const budget = Math.min(
    opts.redactBudgetMs ?? REDACT_BUDGET_MS,
    deadline - Date.now() - AI_MIN_REMAINING_MS
  );

  // ① 隠す(コマごとに順番に。OCR の作業用スレッドは1つ)。1枚の途中でも時間の上限で打ち切る
  const t0 = Date.now();
  const redacted: RedactResult[] = [];
  let budgetExceeded = false;
  try {
    if (images.length === 0) throw new Error("確認する画像がありません");
    for (const img of images) {
      const remaining = budget - (Date.now() - t0);
      if (remaining <= 0) {
        budgetExceeded = true;
        break;
      }
      const controller = new AbortController();
      const r = await withTimeout(redactImage(img, controller.signal), remaining);
      if (r === TIMED_OUT) {
        budgetExceeded = true;
        // 打ち切った処理は、次の段階の切れ目で止まる(共有の OCR スレッドは止めない)
        controller.abort();
        break;
      }
      redacted.push(r);
      frameMs.push(r.ms.total);
    }
  } catch (err) {
    rows.push({
      reviewer: "redact",
      model: "yunet+tesseract",
      verdict: null,
      rules: [],
      reason: null,
      raw_json: redactSummary(redacted, [], budgetExceeded),
      latency_ms: Date.now() - t0,
      error: errorMessage(err),
    });
    return { result: "error", rows, aiCalls, frameMs };
  }

  const reasons = [...new Set(redacted.flatMap((r) => r.reasons))];
  if (budgetExceeded) reasons.push("隠す処理が時間内に終わらなかった");
  const needsHuman = budgetExceeded || redacted.some((r) => r.needsHuman);
  rows.push({
    reviewer: "redact",
    model: "yunet+tesseract",
    verdict: needsHuman ? REDACT_VERDICT.human : REDACT_VERDICT.sent,
    rules: [],
    reason: reasons.length > 0 ? reasons.join(" / ") : null,
    raw_json: redactSummary(redacted, reasons, budgetExceeded),
    latency_ms: Date.now() - t0,
    error: null,
  });

  // QRコードの照合の結果(読むのも塗るのも redactImage の中で済んでいる)。
  // 記録に残すのは種類とホスト名だけ(パスやクエリ、tel: などの中身は残さない)
  const codes = redacted.flatMap((r) => r.qr);
  const blocked = codes.filter((c) => !c.allowed);
  rows.push({
    reviewer: "qr",
    model: "jsqr",
    verdict: codes.length === 0 ? QR_VERDICT.none : blocked.length > 0 ? QR_VERDICT.blocked : QR_VERDICT.allowed,
    rules: [],
    reason: blocked.length > 0 ? `許可リスト外のQRコード ${blocked.length}件` : null,
    raw_json: { codes },
    latency_ms: null,
    error: null,
  });

  // ② 隠しきれないおそれ(許可リスト外のQRコードを含む)があれば、AIには何も送らない
  if (needsHuman) return { result: decideResult(rows), rows, aiCalls, frameMs };

  // ③ 判定A・B・点検C(同じ隠した画像を渡す)
  const masked = redacted.map((r) => r.masked);
  const reviewers: AiReviewerId[] = ["A", "B", "C"];
  const provider = opts.provider;
  if (!provider) {
    for (const id of reviewers) {
      rows.push(errorRow(id, opts.models[id], "AIの呼び出し口がありません(GEMINI_API_KEY が未設定)", null));
    }
    return { result: decideResult(rows), rows, aiCalls, frameMs };
  }

  // 無料枠の1日の上限に近ければ、AI を呼ばずに要確認で終える(429 を待たずに止める)
  if (opts.usage) {
    const quota = checkQuota(opts.models, opts.usage, opts.limitFor);
    if (quota.blocked) {
      for (const id of reviewers) {
        rows.push(
          errorRow(
            id,
            opts.models[id],
            `${QUOTA_SKIP_REASON}(${quota.model}: 直近24時間 ${quota.used}回 / 1日 ${quota.limit}回)`,
            null
          )
        );
      }
      return { result: decideResult(rows), rows, aiCalls, frameMs };
    }
  }

  // 締め切りまでの残りが足りなければ、AI を呼ばずに要確認で終える
  const aiRemaining = deadline - Date.now();
  if (aiRemaining < AI_MIN_REMAINING_MS) {
    for (const id of reviewers) {
      rows.push(errorRow(id, opts.models[id], "締め切りまでの時間が足りないため呼ばなかった", null));
    }
    return { result: decideResult(rows), rows, aiCalls, frameMs };
  }

  const settled = await Promise.allSettled(
    reviewers.map(async (id) => {
      const model = opts.models[id];
      const started = Date.now();
      aiCalls++;
      let text: string;
      try {
        text = await provider.generate({
          reviewer: id,
          model,
          prompt: id === "C" ? DETECT_PROMPT : REVIEW_PROMPT,
          schema: id === "C" ? DETECT_SCHEMA : REVIEW_SCHEMA,
          images: masked,
          timeoutMs: aiRemaining,
        });
      } catch (err) {
        return errorRow(id, model, errorMessage(err), Date.now() - started);
      }
      const latency = Date.now() - started;
      try {
        return id === "C" ? detectRow(model, text, latency) : reviewRow(id, model, text, latency);
      } catch (err) {
        // JSON が壊れている・形が違う
        return {
          ...errorRow(id, model, `返事を読めません: ${errorMessage(err)}`, latency),
          raw_json: { text: text.slice(0, 2000) },
        };
      }
    })
  );
  settled.forEach((s, i) => {
    rows.push(
      s.status === "fulfilled"
        ? s.value
        : errorRow(reviewers[i], opts.models[reviewers[i]], errorMessage(s.reason), null)
    );
  });

  return { result: decideResult(rows), rows, aiCalls, frameMs };
}

// まとめ: 1つでも失敗・要確認・検出・許可リスト外があれば needs_review。
// 判定A・Bがそろって「問題なし」、点検Cが「検出なし」のときだけ clear
export function decideResult(rows: ReviewRow[]): MagiResult {
  if (rows.length === 0) return "needs_review";
  if (rows.some((r) => r.error)) return "needs_review";
  const redact = rows.find((r) => r.reviewer === "redact");
  if (!redact || redact.verdict !== REDACT_VERDICT.sent) return "needs_review";
  if (rows.some((r) => r.reviewer === "qr" && r.verdict === QR_VERDICT.blocked)) return "needs_review";
  const a = rows.find((r) => r.reviewer === "A");
  const b = rows.find((r) => r.reviewer === "B");
  const c = rows.find((r) => r.reviewer === "C");
  if (a?.verdict !== REVIEW_OK || b?.verdict !== REVIEW_OK) return "needs_review";
  // 「問題なし」なのに基準(R1〜R4)を挙げている返事は食い違っているので、要確認に倒す
  if (a.rules.length > 0 || b.rules.length > 0) return "needs_review";
  if (c?.verdict !== DETECT_VERDICT.none) return "needs_review";
  return "clear";
}

function reviewRow(id: AiReviewerId, model: string, text: string, latency: number): ReviewRow {
  const answer = parseReviewAnswer(text);
  return {
    reviewer: id,
    model,
    verdict: answer.verdict,
    rules: answer.rules,
    reason: answer.reason,
    raw_json: answer,
    latency_ms: latency,
    error: null,
  };
}

function detectRow(model: string, text: string, latency: number): ReviewRow {
  const answer = parseDetectAnswer(text);
  // 見つけたものの一覧。どれか1つでもあれば担当者へ(許可リストのURLでも、今の段階では通さない)
  const found = [
    ...(answer.instruction ? ["instruction"] : []),
    ...(answer.phone ? ["phone"] : []),
    ...(answer.address ? ["address"] : []),
    ...(answer.urls.length > 0 ? ["url"] : []),
    ...(answer.qr ? ["qr"] : []),
  ];
  return {
    reviewer: "C",
    model,
    verdict: found.length > 0 ? DETECT_VERDICT.found : DETECT_VERDICT.none,
    rules: found,
    reason: found.length > 0 ? `見つかったもの: ${found.join(", ")}` : null,
    raw_json: answer,
    latency_ms: latency,
    error: null,
  };
}

function errorRow(id: AiReviewerId, model: string, error: string, latency: number | null): ReviewRow {
  return {
    reviewer: id,
    model,
    verdict: null,
    rules: [],
    reason: null,
    raw_json: null,
    latency_ms: latency,
    error: error.slice(0, 1000),
  };
}

// 隠した結果の記録。読み取った文字そのものは残さず、種類と件数だけにする
function redactSummary(redacted: RedactResult[], reasons: string[], budgetExceeded: boolean) {
  return {
    frames: redacted.map((r) => ({
      faces: r.faces,
      textKinds: r.textKinds,
      needsHuman: r.needsHuman,
      ms: r.ms,
    })),
    reasons,
    budgetExceeded,
  };
}

const TIMED_OUT = Symbol("timed out");

// 時間の上限を付けて待つ。超えたら TIMED_OUT を返す(元の処理は呼び出し側で止める)
async function withTimeout<T>(p: Promise<T>, ms: number): Promise<T | typeof TIMED_OUT> {
  // 打ち切ったあとで元の処理が失敗しても、未処理の例外にしない
  p.catch(() => {});
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<typeof TIMED_OUT>((resolve) => {
    timer = setTimeout(() => resolve(TIMED_OUT), ms);
  });
  try {
    return await Promise.race([p, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
