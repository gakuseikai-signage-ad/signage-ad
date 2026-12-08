import jsQR from "jsqr";
import sharp from "sharp";
import { ALLOWED_URL_DOMAINS } from "./config";

// QRコードをプログラムで読み、中のURLを許可リストと照らし合わせる(AIの読み取りに任せない)。
// 隠す前の画像で読む(黒塗りでQRコードが欠けることがあるため)。読むのはこのサーバーの中だけで、外へは送らない

// 読み取りに使う画像の長辺。大きすぎると遅く、小さすぎると細かいQRコードが読めない
const QR_MAX_SIDE = 1500;
// 1枚の画像から読むQRコードの数の上限(jsQR は1回に1つしか読まないので、読んだ所を塗りつぶして繰り返す)
const MAX_CODES = 5;

export interface QrFinding {
  // 読み取った中身(URL など)
  data: string;
  allowed: boolean;
}

// 許可リストのドメインそのものか、そのサブドメインなら true。
// xsus.ac.jp のような偽のドメインを通さないよう、"." の直後で一致させる
export function isAllowedUrl(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    return false;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return false;
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  return ALLOWED_URL_DOMAINS.some((d) => host === d || host.endsWith(`.${d}`));
}

export async function decodeQrCodes(image: Buffer): Promise<QrFinding[]> {
  const { data, info } = await sharp(image)
    .rotate()
    .resize(QR_MAX_SIDE, QR_MAX_SIDE, { fit: "inside", withoutEnlargement: true })
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const pixels = new Uint8ClampedArray(data.buffer, data.byteOffset, data.byteLength);
  const findings: QrFinding[] = [];
  for (let i = 0; i < MAX_CODES; i++) {
    const code = jsQR(pixels, info.width, info.height, { inversionAttempts: "attemptBoth" });
    if (!code) break;
    findings.push({ data: code.data, allowed: isAllowedUrl(code.data) });
    // 読んだQRコードの範囲を白く塗って、次のQRコードを探す
    const loc = code.location;
    const xs = [loc.topLeftCorner.x, loc.topRightCorner.x, loc.bottomLeftCorner.x, loc.bottomRightCorner.x];
    const ys = [loc.topLeftCorner.y, loc.topRightCorner.y, loc.bottomLeftCorner.y, loc.bottomRightCorner.y];
    const pad = 4;
    const x0 = Math.max(0, Math.floor(Math.min(...xs)) - pad);
    const x1 = Math.min(info.width - 1, Math.ceil(Math.max(...xs)) + pad);
    const y0 = Math.max(0, Math.floor(Math.min(...ys)) - pad);
    const y1 = Math.min(info.height - 1, Math.ceil(Math.max(...ys)) + pad);
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const o = (y * info.width + x) * 4;
        pixels[o] = pixels[o + 1] = pixels[o + 2] = 255;
      }
    }
  }
  return findings;
}
