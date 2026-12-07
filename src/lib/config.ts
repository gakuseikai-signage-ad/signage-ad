// サーバー側専用の運用設定。環境変数で上書きでき、未設定・不正値(NaN・0以下)なら既定値を使う。
// NEXT_PUBLIC_ でない環境変数はブラウザのバンドルでは undefined になるため、
// クライアントコンポーネントからは import せず、サーバー側から props で渡すこと。

function readPositiveNumber(raw: string | undefined, fallback: number, integer: boolean): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) return fallback;
  if (integer && !Number.isInteger(value)) return fallback;
  return value;
}

// 同時に表示する最大件数。超えた分は待機キューに入る。
export const MAX_DISPLAY_SLOTS = readPositiveNumber(process.env.MAX_DISPLAY_SLOTS, 10, true);

// 動画の尺の上限(秒)
export const MAX_VIDEO_DURATION_SECONDS = readPositiveNumber(
  process.env.MAX_VIDEO_DURATION_SECONDS,
  30,
  false
);

// アップロードできるファイルサイズの上限(バイト)。既定 50MB。
// Supabase のバケット file_size_limit も同じ値にしておく(supabase/migrations-2026-12.sql)。
export const MAX_UPLOAD_BYTES = readPositiveNumber(
  process.env.MAX_UPLOAD_BYTES,
  50 * 1024 * 1024,
  true
);
