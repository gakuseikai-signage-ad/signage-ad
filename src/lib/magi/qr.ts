import jsQR from "jsqr";
import sharp from "sharp";
import { ALLOWED_URL_DOMAINS } from "./config";

// QRコードをプログラムで読み、中身を許可リストと照らし合わせる(AIの読み取りに任せない)。
// 読んだQRコードは、AIに送る画像では黒く塗る(中身の電話番号・連絡先などを送らないため)。
// 許可リスト外のものが1つでもあれば、その申請はAIに送らず担当者へ回す(redact.ts)

// 読み取りに使う画像の長辺。大きすぎると遅く、小さすぎると細かいQRコードが読めない
const QR_MAX_SIDE = 1500;
// 複数のQRコードを読むためのタイルの分け方(3×3・5×5。試した中で取りこぼしが少なく、1枚約0.8秒)。
// それでも並べ方によっては読み残す(jsQR の限界)。読み残したQRコードは塗られないが、
// その模様を OCR が「読めていない英数字」と読んで担当者行きになることが多い(確実ではない)
const QR_TILE_GRIDS = [3, 5];
// 1枚の画像から読むQRコードの数の上限(jsQR は1回に1つしか読まないので、読んだ所を塗りつぶして繰り返す)。
// この数に届いたら、読み残し(塗られないQRコード)があるかもしれないので、呼び出し側で担当者へ回す
export const MAX_QR_CODES = 5;

export interface QrFinding {
  // url: http(s) の URL / other: それ以外(tel:・mailto:・vCard・ただの文字など)
  type: "url" | "other";
  // URL のホスト名だけ(パスやクエリは個人の ID を含みうるので持たない)。other は null
  host: string | null;
  allowed: boolean;
  // decodeQrCodes に渡した画像の座標での範囲
  box: { x: number; y: number; w: number; h: number };
}

// LINE の友だち追加など、個人に直接つながる URL のパス(line.me でも通さない)
const PERSONAL_LINE_PATHS = [/^\/r\/ti\//i, /^\/ti\//i];

// 許可リストのドメインそのものか、そのサブドメインの http(s) URL なら true。
// xsus.ac.jp のような偽のドメインを通さないよう、"." の直後で一致させる
export function isAllowedUrl(value: string): boolean {
  const url = parseHttpUrl(value);
  if (!url) return false;
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (!ALLOWED_URL_DOMAINS.some((d) => host === d || host.endsWith(`.${d}`))) return false;
  if (
    (host === "line.me" || host.endsWith(".line.me")) &&
    PERSONAL_LINE_PATHS.some((p) => p.test(url.pathname))
  ) {
    return false;
  }
  return true;
}

function parseHttpUrl(value: string): URL | null {
  try {
    const url = new URL(value.trim());
    return url.protocol === "https:" || url.protocol === "http:" ? url : null;
  } catch {
    return null;
  }
}

// image は向きを直した画像、W・H はその大きさ。
// jsQR は1つの画像に複数のQRコードがあると1つも読めないことがあるので、
// 全体に加えて、重なりのあるタイル(QR_TILE_GRIDS)でも読む
export async function decodeQrCodes(image: Buffer, W: number, H: number): Promise<QrFinding[]> {
  const { data, info } = await sharp(image)
    .resize(QR_MAX_SIDE, QR_MAX_SIDE, { fit: "inside", withoutEnlargement: true })
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const IW = info.width;
  const IH = info.height;
  const sx = W / IW;
  const sy = H / IH;
  // 読んだQRコードは白く塗り、ほかの範囲で同じものを読み直さないようにする
  const pixels = new Uint8ClampedArray(data.buffer, data.byteOffset, data.byteLength);
  const findings: QrFinding[] = [];

  const regions: { left: number; top: number; width: number; height: number }[] = [
    { left: 0, top: 0, width: IW, height: IH },
  ];
  for (const n of QR_TILE_GRIDS) {
    const tw = Math.ceil(IW / n);
    const th = Math.ceil(IH / n);
    const ox = Math.round(tw * 0.25);
    const oy = Math.round(th * 0.25);
    for (let gy = 0; gy < n; gy++) {
      for (let gx = 0; gx < n; gx++) {
        const left = Math.max(0, gx * tw - ox);
        const top = Math.max(0, gy * th - oy);
        regions.push({ left, top, width: Math.min(IW - left, tw + ox * 2), height: Math.min(IH - top, th + oy * 2) });
      }
    }
  }

  for (const r of regions) {
    if (r.width < 21 || r.height < 21) continue;
    for (let i = 0; i < MAX_QR_CODES && findings.length < MAX_QR_CODES; i++) {
      // この範囲の画素を写して読む(白く塗った所も反映される)
      const part = new Uint8ClampedArray(r.width * r.height * 4);
      for (let y = 0; y < r.height; y++) {
        const from = ((r.top + y) * IW + r.left) * 4;
        part.set(pixels.subarray(from, from + r.width * 4), y * r.width * 4);
      }
      const code = jsQR(part, r.width, r.height, { inversionAttempts: "attemptBoth" });
      if (!code) break;
      const url = parseHttpUrl(code.data);
      const loc = code.location;
      const xs = [loc.topLeftCorner.x, loc.topRightCorner.x, loc.bottomLeftCorner.x, loc.bottomRightCorner.x];
      const ys = [loc.topLeftCorner.y, loc.topRightCorner.y, loc.bottomLeftCorner.y, loc.bottomRightCorner.y];
      // 外側の余白の分も含めて少し広く取る(座標は縮めた画像全体のもの)
      const pad = Math.max(4, (Math.max(...xs) - Math.min(...xs)) * 0.08);
      const x0 = Math.max(0, Math.floor(r.left + Math.min(...xs) - pad));
      const x1 = Math.min(IW - 1, Math.ceil(r.left + Math.max(...xs) + pad));
      const y0 = Math.max(0, Math.floor(r.top + Math.min(...ys) - pad));
      const y1 = Math.min(IH - 1, Math.ceil(r.top + Math.max(...ys) + pad));
      findings.push({
        type: url ? "url" : "other",
        host: url ? url.hostname.toLowerCase() : null,
        allowed: isAllowedUrl(code.data),
        box: { x: x0 * sx, y: y0 * sy, w: (x1 - x0 + 1) * sx, h: (y1 - y0 + 1) * sy },
      });
      for (let y = y0; y <= y1; y++) {
        for (let x = x0; x <= x1; x++) {
          const o = (y * IW + x) * 4;
          pixels[o] = pixels[o + 1] = pixels[o + 2] = 255;
        }
      }
    }
    if (findings.length >= MAX_QR_CODES) break;
  }
  return findings;
}
