// 申請ファイルの形式判定。環境変数を読まないため、クライアント・サーバーの両方から import してよい。

export const IMAGE_DISPLAY_SECONDS = 10;

export const ALLOWED_IMAGE_TYPES = ["image/jpeg", "image/png", "image/webp"] as const;
export const ALLOWED_VIDEO_TYPES = ["video/mp4", "video/webm", "video/quicktime"] as const;

export type AllowedMimeType =
  | (typeof ALLOWED_IMAGE_TYPES)[number]
  | (typeof ALLOWED_VIDEO_TYPES)[number];

export function isAllowedImageType(type: string): boolean {
  return (ALLOWED_IMAGE_TYPES as readonly string[]).includes(type);
}

export function isAllowedVideoType(type: string): boolean {
  return (ALLOWED_VIDEO_TYPES as readonly string[]).includes(type);
}

export function mediaCategory(type: AllowedMimeType): "image" | "video" {
  return isAllowedImageType(type) ? "image" : "video";
}

// 保存名の拡張子は、クライアントのファイル名ではなく判定した MIME から決める
const EXTENSION_BY_MIME: Record<AllowedMimeType, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "video/mp4": "mp4",
  "video/webm": "webm",
  "video/quicktime": "mov",
};

export function extensionForMime(type: AllowedMimeType): string {
  return EXTENSION_BY_MIME[type];
}

// ftyp ボックスの major brand。許可リスト方式にして、HEIC(heic/mif1 など)や AVIF(avif/avis)を弾く。
const MP4_BRANDS = new Set([
  "isom", "iso2", "iso3", "iso4", "iso5", "iso6", "iso8", "iso9",
  "mp41", "mp42", "avc1", "M4V ", "M4VH", "M4VP", "mmp4", "dash", "MSNV", "XAVC",
  // 古い携帯・一部の変換ソフトが出す MP4 系(3GPP/3GPP2・MPEG-4 v1・Flash の f4v)
  "3gp4", "3gp5", "3g2a", "mp71", "f4v ",
]);
const QUICKTIME_BRANDS = new Set(["qt  "]);

function ascii(bytes: Uint8Array, start: number, end: number): string {
  return String.fromCharCode(...bytes.slice(start, end));
}

// File.type はクライアントの自己申告であり偽装可能なため、先頭バイト(マジックナンバー)で実体を確認する。
// header には先頭 64 バイト程度を渡す。判定できなければ null。
export function sniffMimeType(header: Uint8Array): AllowedMimeType | null {
  if (header.length < 12) return null;

  if (header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff) return "image/jpeg";
  if (header[0] === 0x89 && header[1] === 0x50 && header[2] === 0x4e && header[3] === 0x47) {
    return "image/png";
  }
  if (ascii(header, 0, 4) === "RIFF" && ascii(header, 8, 12) === "WEBP") return "image/webp";

  if (ascii(header, 4, 8) === "ftyp") {
    const majorBrand = ascii(header, 8, 12);
    if (QUICKTIME_BRANDS.has(majorBrand)) return "video/quicktime";
    if (MP4_BRANDS.has(majorBrand)) return "video/mp4";
    return null;
  }

  // EBML(Matroska 系)。DocType が webm のものだけ受け付ける(mkv は Chromium で再生できない場合がある)
  if (header[0] === 0x1a && header[1] === 0x45 && header[2] === 0xdf && header[3] === 0xa3) {
    return ascii(header, 0, header.length).includes("webm") ? "video/webm" : null;
  }

  return null;
}

export function formatMegabytes(bytes: number): string {
  return `${Math.floor(bytes / (1024 * 1024))}MB`;
}
