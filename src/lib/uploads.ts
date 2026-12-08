import { createServiceRoleClient } from "@/lib/supabase/server";
import { MAX_UPLOAD_BYTES, MAX_VIDEO_DURATION_SECONDS } from "@/lib/config";
import {
  AllowedMimeType,
  IMAGE_DISPLAY_SECONDS,
  extensionForMime,
  formatMegabytes,
  isAllowedImageType,
  isAllowedVideoType,
  mediaCategory,
  sniffMimeType,
} from "@/lib/media";

type SupabaseServiceClient = ReturnType<typeof createServiceRoleClient>;

export const BUCKET = "videos";

// 申請フロー:
//   ① POST /api/applications          入力を検証し、incoming/<uuid> への署名付きアップロードURLを発行
//   ② ブラウザ → Supabase Storage      署名付きURLのトークンで直接 PUT(Vercel の本文上限を回避)
//   ③ POST /api/applications/confirm  実サイズとマジックバイトを検証し、<uuid>.<拡張子> へ移動して行を登録
// incoming/ に残っているのは未確定のファイルだけなので、古いものは管理画面表示と表示APIのついでに掃除する。
export const INCOMING_PREFIX = "incoming";
const INCOMING_PATH_PATTERN =
  /^incoming\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;
// 署名付きアップロードURLの有効期間は Supabase 側で2時間固定(storage-js の createSignedUploadUrl の説明)。
// それに確定までの余裕1時間を足した3時間を過ぎた未確定ファイルを消す。
const STALE_INCOMING_MS = 3 * 60 * 60 * 1000;
// 公開の表示APIから呼ぶときの間引き間隔。サーバーレスではインスタンスごとの記録なので目安
const CLEANUP_MIN_INTERVAL_MS = 10 * 60 * 1000;
let lastCleanupAt = 0;
const HEADER_BYTES = 64;

export class UploadError extends Error {
  constructor(
    message: string,
    public status: number
  ) {
    super(message);
  }
}

export interface ApplicationInput {
  applicantName: string;
  applicantType: "group" | "individual";
  applicantEmail: string;
  requestedDisplayDays: number;
  declaredType: AllowedMimeType;
  declaredSize: number;
  durationSeconds: number;
}

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function sizeLimitMessage() {
  return `ファイルサイズが上限(${formatMegabytes(MAX_UPLOAD_BYTES)})を超えています。動画を短くするか、解像度を下げてから申請してください。`;
}

export function unsupportedTypeMessage() {
  return "対応していないファイル形式です。動画は MP4・WebM・MOV、画像は JPEG・PNG・WebP を選んでください(iPhone の HEIC 画像は JPEG に変換してください)。";
}

export function durationLimitMessage() {
  return `動画の尺は${MAX_VIDEO_DURATION_SECONDS}秒以内にしてください。`;
}

// ①と③で共通の入力検証。不正なら UploadError を投げる。
export function parseApplicationInput(body: unknown): ApplicationInput {
  if (!body || typeof body !== "object") throw new UploadError("入力内容が不正です。", 400);
  const b = body as Record<string, unknown>;

  const applicantName = typeof b.applicant_name === "string" ? b.applicant_name.trim() : "";
  const applicantEmail = typeof b.applicant_email === "string" ? b.applicant_email.trim() : "";
  if (!applicantName || applicantName.length > 100) {
    throw new UploadError("団体名 / お名前を100文字以内で入力してください。", 400);
  }
  if (!EMAIL_PATTERN.test(applicantEmail) || applicantEmail.length > 254) {
    throw new UploadError("連絡先メールアドレスが正しくありません。", 400);
  }

  const applicantType = b.applicant_type;
  if (applicantType !== "group" && applicantType !== "individual") {
    throw new UploadError("申請種別が不正です。", 400);
  }

  const requestedDisplayDays = Number(b.requested_display_days);
  if (!Number.isInteger(requestedDisplayDays) || requestedDisplayDays < 1 || requestedDisplayDays > 90) {
    throw new UploadError("掲載希望期間が不正です。", 400);
  }

  const declaredType = typeof b.file_type === "string" ? b.file_type : "";
  if (!isAllowedImageType(declaredType) && !isAllowedVideoType(declaredType)) {
    throw new UploadError(unsupportedTypeMessage(), 415);
  }

  const declaredSize = Number(b.file_size);
  if (!Number.isInteger(declaredSize) || declaredSize <= 0) {
    throw new UploadError("ファイルが空か、読み込めませんでした。", 400);
  }
  if (declaredSize > MAX_UPLOAD_BYTES) throw new UploadError(sizeLimitMessage(), 413);

  let durationSeconds = IMAGE_DISPLAY_SECONDS;
  if (isAllowedVideoType(declaredType)) {
    // 申告値の偽装は防げないため、表示側でも尺+数秒の見張りタイマーで次へ進める
    const declaredDuration = Number(b.video_duration_seconds);
    if (!Number.isFinite(declaredDuration) || declaredDuration <= 0) {
      throw new UploadError("動画の尺を読み取れませんでした。別のファイルを試してください。", 400);
    }
    if (declaredDuration > MAX_VIDEO_DURATION_SECONDS) {
      throw new UploadError(durationLimitMessage(), 400);
    }
    durationSeconds = declaredDuration;
  }

  return {
    applicantName,
    applicantType,
    applicantEmail,
    requestedDisplayDays,
    declaredType: declaredType as AllowedMimeType,
    declaredSize,
    durationSeconds,
  };
}

// ① 署名付きアップロードURLを発行する。保存先は推測できない UUID。
export async function createIncomingUpload(supabase: SupabaseServiceClient) {
  const uploadPath = `${INCOMING_PREFIX}/${crypto.randomUUID()}`;
  const { data, error } = await supabase.storage.from(BUCKET).createSignedUploadUrl(uploadPath);
  if (error || !data) {
    console.error("[upload] 署名付きURLの発行に失敗", error);
    throw new UploadError("アップロードの準備に失敗しました。時間をおいて再度お試しください。", 500);
  }
  return { uploadPath, uploadUrl: data.signedUrl };
}

export function parseIncomingPath(value: unknown): { path: string; uuid: string } {
  const match = typeof value === "string" ? INCOMING_PATH_PATTERN.exec(value) : null;
  if (!match) throw new UploadError("アップロード先が不正です。最初からやり直してください。", 400);
  return { path: match[0], uuid: match[1] };
}

async function getObjectSize(supabase: SupabaseServiceClient, path: string): Promise<number | null> {
  const { data, error } = await supabase.storage.from(BUCKET).info(path);
  if (!error && data) {
    const size = data.size ?? (data.metadata as { size?: unknown } | undefined)?.size;
    if (typeof size === "number") return size;
  }

  // info が使えない環境向けの予備: 一覧からメタデータのサイズを読む
  const name = path.slice(INCOMING_PREFIX.length + 1);
  const { data: listed, error: listError } = await supabase.storage
    .from(BUCKET)
    .list(INCOMING_PREFIX, { search: name, limit: 10 });
  // 一覧が取れない・サイズが読めないのは一時的な失敗として 500 にする(不合格扱いでファイルを消さないため)。
  // null を返すのは「一覧は取れたがファイルが無い」ときだけ
  if (listError) {
    console.error("[upload] サイズの取得に失敗", path, error, listError);
    throw new UploadError("ファイルの確認に失敗しました。時間をおいて再度お試しください。", 500);
  }
  const found = listed?.find((o) => o.name === name);
  if (!found) return null;
  const size = found.metadata?.size;
  if (typeof size !== "number") {
    console.error("[upload] サイズが読めない", path, found.metadata);
    throw new UploadError("ファイルの確認に失敗しました。時間をおいて再度お試しください。", 500);
  }
  return size;
}

// 先頭バイトだけを読む(50MB を丸ごとダウンロードしない)
async function readHeaderBytes(supabase: SupabaseServiceClient, path: string): Promise<Uint8Array> {
  const { data, error } = await supabase.storage.from(BUCKET).createSignedUrl(path, 60);
  if (error || !data) {
    console.error("[upload] 読み取り用URLの発行に失敗", path, error);
    throw new UploadError("アップロードしたファイルを確認できませんでした。", 500);
  }

  const res = await fetch(data.signedUrl, {
    headers: { Range: `bytes=0-${HEADER_BYTES - 1}` },
    cache: "no-store",
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok || !res.body) {
    console.error("[upload] 先頭バイトの取得に失敗", path, res.status);
    throw new UploadError("アップロードしたファイルを確認できませんでした。", 500);
  }

  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (total < HEADER_BYTES) {
    const { done, value } = await reader.read();
    if (done || !value) break;
    chunks.push(value);
    total += value.length;
  }
  await reader.cancel().catch(() => {});

  const header = new Uint8Array(Math.min(total, HEADER_BYTES));
  let offset = 0;
  for (const chunk of chunks) {
    const part = chunk.subarray(0, header.length - offset);
    header.set(part, offset);
    offset += part.length;
    if (offset >= header.length) break;
  }
  return header;
}

async function removeQuietly(supabase: SupabaseServiceClient, path: string) {
  const { error } = await supabase.storage.from(BUCKET).remove([path]);
  if (error) console.error("[upload] 不合格ファイルの削除に失敗", path, error);
}

// ③ アップロード済みファイルを検証して確定する。不合格ならファイルを消して UploadError を投げる。
// 戻り値は確定後の保存パスと、判定した MIME。
export async function verifyAndFinalizeUpload(
  supabase: SupabaseServiceClient,
  incoming: { path: string; uuid: string },
  input: ApplicationInput
): Promise<{ videoPath: string; mimeType: AllowedMimeType }> {
  try {
    const size = await getObjectSize(supabase, incoming.path);
    if (size === null) {
      throw new UploadError("アップロードしたファイルが見つかりません。最初からやり直してください。", 400);
    }
    if (size <= 0) throw new UploadError("ファイルが空です。", 400);
    if (size > MAX_UPLOAD_BYTES) throw new UploadError(sizeLimitMessage(), 413);

    const mimeType = sniffMimeType(await readHeaderBytes(supabase, incoming.path));
    if (!mimeType) throw new UploadError(unsupportedTypeMessage(), 415);
    if (mediaCategory(mimeType) !== mediaCategory(input.declaredType)) {
      throw new UploadError("ファイルの内容が選択された形式と一致しません。", 415);
    }

    // 移動で incoming のパスを消費する(同じアップロードを二度確定させない)
    const videoPath = `${incoming.uuid}.${extensionForMime(mimeType)}`;
    const { error: moveError } = await supabase.storage.from(BUCKET).move(incoming.path, videoPath);
    if (moveError) {
      console.error("[upload] 保存先への移動に失敗", incoming.path, moveError);
      throw new UploadError("ファイルの保存に失敗しました。時間をおいて再度お試しください。", 500);
    }

    return { videoPath, mimeType };
  } catch (err) {
    // 検証で不合格(400/413/415)のときだけ消す。署名URL発行・先頭バイト取得・タイムアウト・移動などの
    // 一時的な失敗(500 系や想定外の例外)ではファイルを残し、同じアップロードで再試行できるようにする。
    // 残ったものは確定されなければ STALE_INCOMING_MS 後の掃除で消える。
    if (err instanceof UploadError && isRejectionStatus(err.status)) {
      await removeQuietly(supabase, incoming.path);
    }
    throw err;
  }
}

function isRejectionStatus(status: number) {
  return status === 400 || status === 413 || status === 415;
}

// 確定されずに incoming/ に残ったファイル(ブラウザを閉じた等)を、STALE_INCOMING_MS(3時間)経ったら消す。
// 管理画面表示のついでに、1回あたり最大100件まで。
export async function cleanupStaleIncomingUploads(supabase: SupabaseServiceClient) {
  const { data, error } = await supabase.storage.from(BUCKET).list(INCOMING_PREFIX, {
    limit: 100,
    sortBy: { column: "created_at", order: "asc" },
  });
  if (error) {
    console.error("[upload] incoming の一覧取得に失敗", error);
    return;
  }

  const threshold = Date.now() - STALE_INCOMING_MS;
  const stale = (data ?? [])
    .filter((o) => o.id && o.created_at && new Date(o.created_at).getTime() < threshold)
    .map((o) => `${INCOMING_PREFIX}/${o.name}`)
    .filter((p) => INCOMING_PATH_PATTERN.test(p));
  if (stale.length === 0) return;

  const { error: removeError } = await supabase.storage.from(BUCKET).remove(stale);
  if (removeError) console.error("[upload] 古い未確定ファイルの削除に失敗", removeError);
}

// 公開の表示API(60秒ごとのポーリング)から呼ぶ版。前回から10分たっていなければ何もしない。
// モジュール変数での間引きなので、サーバーレスではインスタンスごとの緩い間引きになる。
// 例外は投げない(表示APIの応答を壊さないため)。
export async function cleanupStaleIncomingUploadsThrottled(supabase: SupabaseServiceClient) {
  const now = Date.now();
  if (now - lastCleanupAt < CLEANUP_MIN_INTERVAL_MS) return;
  lastCleanupAt = now;
  try {
    await cleanupStaleIncomingUploads(supabase);
  } catch (err) {
    console.error("[upload] 未確定ファイルの掃除で例外", err);
  }
}

// 却下メールを保留している間のファイルの置き場所。確定時の <uuid>.<拡張子> は申請者が知り得る公開URLなので、
// 保留中は推測できない held/<新しい uuid>.<拡張子> へ移す(取り消して未対応に戻した後もこのパスのまま使う)。
// incoming/ の掃除(cleanupStaleIncomingUploads)は incoming/ だけを見るため、held/ のファイルには触らない
export const HELD_PREFIX = "held";

export function newHeldPath(currentPath: string): string {
  const dot = currentPath.lastIndexOf(".");
  const slash = currentPath.lastIndexOf("/");
  const ext = dot > slash ? currentPath.slice(dot) : "";
  return `${HELD_PREFIX}/${crypto.randomUUID()}${ext}`;
}

// 同じバケット内でファイルを移す。移せたら true(失敗はログに出す)
export async function moveObject(
  supabase: SupabaseServiceClient,
  from: string,
  to: string
): Promise<boolean> {
  try {
    const { error } = await supabase.storage.from(BUCKET).move(from, to);
    if (error) {
      console.error("[storage] ファイルの移動に失敗", { from, to }, error);
      return false;
    }
    return true;
  } catch (err) {
    console.error("[storage] ファイルの移動中に例外", { from, to }, err);
    return false;
  }
}

// ファイルを消す。消せたら true(失敗はログに出すだけで投げない)
export async function removeObject(supabase: SupabaseServiceClient, path: string): Promise<boolean> {
  try {
    const { error } = await supabase.storage.from(BUCKET).remove([path]);
    if (error) {
      console.error("[storage] ファイルの削除に失敗", path, error);
      return false;
    }
    return true;
  } catch (err) {
    console.error("[storage] ファイルの削除中に例外", path, err);
    return false;
  }
}

// ファイルがあるか。分からない(通信の失敗など)ときは null。
// storage-js の exists は、無いとき(400 / 404)だけ data: false を返し、それ以外の失敗は例外を投げる
export async function objectExists(
  supabase: SupabaseServiceClient,
  path: string
): Promise<boolean | null> {
  try {
    const { data } = await supabase.storage.from(BUCKET).exists(path);
    return data;
  } catch (err) {
    console.error("[storage] ファイルの有無の確認中に例外", path, err);
    return null;
  }
}
