// MAGI(AIによる一次確認)の設定。重い処理(顔検出・OCR・ffmpeg)は読み込まない軽いファイルにとどめる

// display_settings.magi_mode の値
// off: 何もしない / log_only: 記録だけ(管理画面に出さない) / show: 判定を表示 / auto: 自動承認
export const MAGI_MODES = ["off", "log_only", "show", "auto"] as const;
export type MagiMode = (typeof MAGI_MODES)[number];

// 今の段階で選べるモード。show と auto は次の段階で有効にする
export const MAGI_ENABLED_MODES: readonly MagiMode[] = ["off", "log_only"];

export function isMagiMode(value: unknown): value is MagiMode {
  return typeof value === "string" && (MAGI_MODES as readonly string[]).includes(value);
}

// applications.magi_result の値
export type MagiResult = "clear" | "needs_review" | "error";

// ai_reviews.reviewer の値
export type MagiReviewer = "A" | "B" | "C" | "qr" | "redact";

// 使うモデル。無料枠のモデル名は変わりやすいので環境変数で差し替える(既定値はここだけで変える)。
// AI Studio の無料枠の上限(2026-12-08 確認):
//   Gemini 3.8 Flash / 3.6 Flash / 3 Flash: 5 RPM・250K TPM・20 RPD(1日20回で足りない)
//   Gemini 3.5 Flash-Lite / 3.1 Flash-Lite: 15 RPM・250K TPM・500 RPD
//   Gemini 2.5 Flash-Lite: 10 RPM・20 RPD
//   Gemma 4 26B / 31B: 30 RPM・16K TPM・14.4K RPD(画像入力ができるか未確認のため既定にしない)
// 1件の申請につき、判定A・B・点検Cが1回ずつ(動画のコマもまとめて1回で送る)= 3リクエスト。
// B と C は同じモデルなので、1日の上限はそのモデルで 2リクエスト/件 になる。429 は要確認として扱う
export const DEFAULT_MODELS = {
  A: "gemini-3.5-flash-lite",
  B: "gemini-3.1-flash-lite",
  C: "gemini-3.1-flash-lite",
} as const;

export function magiModels(): { A: string; B: string; C: string } {
  return {
    A: process.env.MAGI_MODEL_A?.trim() || DEFAULT_MODELS.A,
    B: process.env.MAGI_MODEL_B?.trim() || DEFAULT_MODELS.B,
    C: process.env.MAGI_MODEL_C?.trim() || DEFAULT_MODELS.C,
  };
}

// gemini: Gemini API を呼ぶ / fake: 通信せず決まった結果を返す(開発・確認用)。
// 未設定なら gemini(fake の「問題なし」が本番の記録に紛れないよう、fake は明示したときだけ)
export type MagiProviderName = "gemini" | "fake";

export function magiProviderName(): MagiProviderName {
  return process.env.MAGI_PROVIDER?.trim() === "fake" ? "fake" : "gemini";
}

// AIに送る画像の長辺(px)。検出は元の解像度で行い、隠したあとでこの大きさまで縮める
export const MAX_SIDE = 768;

// 動画から抜き出すコマの位置(尺に対する割合)
export const FRAME_POSITIONS = [0.1, 0.4, 0.7, 0.95];

// 隠す処理全体の時間の上限(ミリ秒)。超えたらAIに送らず担当者へ回す(関数の maxDuration 60秒に収めるため)
export const REDACT_BUDGET_MS = 25_000;

// 1回のAI呼び出しの時間の上限(ミリ秒)。全体の締め切りまでの残りがこれより短ければ、残りに合わせる
export const AI_TIMEOUT_MS = 20_000;

// 確認全体の締め切り(確認の関数が呼ばれてからのミリ秒)。maxDuration 60秒より手前で、記録を書く時間を残す
export const REVIEW_DEADLINE_MS = 50_000;

// AIを呼ぶ前に、締め切りまでこれだけ残っていなければ、呼ばずに要確認で終える(ミリ秒)
export const AI_MIN_REMAINING_MS = 5_000;

// QRコード・URLで通すドメイン(このドメインそのものか、そのサブドメイン)。
// それ以外は担当者へ回す(magi-criteria-and-prompts.md の許可リスト案)
export const ALLOWED_URL_DOMAINS = [
  "sus.ac.jp",
  "forms.gle",
  "docs.google.com",
  "x.com",
  "twitter.com",
  "instagram.com",
  "youtube.com",
  "youtu.be",
  "line.me",
  "tiktok.com",
];
