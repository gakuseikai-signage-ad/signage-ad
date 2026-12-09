// ai_reviews.verdict に書く値。管理画面(判定の表示・試行の集計)からも読むので、重い部品(顔検出・OCR)を読まないここに置く
export const REDACT_VERDICT = { sent: "AIへ送信", human: "担当者へ" } as const;
export const QR_VERDICT = { none: "なし", allowed: "許可リスト内", blocked: "許可リスト外" } as const;
export const DETECT_VERDICT = { none: "検出なし", found: "検出あり" } as const;
export const REVIEW_OK = "問題なし";
