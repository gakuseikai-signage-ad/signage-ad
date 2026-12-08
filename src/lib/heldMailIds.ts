// 保留メールの操作 API に渡す id の一覧(画面に出ていた行だけを操作するため)。
// サーバーとブラウザの両方で使う(依存なし)

// 1回のリクエストで渡せる id の上限。これより多いときは画面側で分けて送る
export const MAX_HELD_IDS_PER_REQUEST = 50;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_PATTERN.test(value);
}

// { ids: string[] } を読み、uuid の配列(1〜上限件、重複なし)なら返す。形が違えば null
export function parseHeldIds(body: unknown): string[] | null {
  if (!body || typeof body !== "object") return null;
  const ids = (body as { ids?: unknown }).ids;
  if (!Array.isArray(ids) || ids.length === 0 || ids.length > MAX_HELD_IDS_PER_REQUEST) return null;
  if (!ids.every(isUuid)) return null;
  return Array.from(new Set(ids.map((id) => id.toLowerCase())));
}
