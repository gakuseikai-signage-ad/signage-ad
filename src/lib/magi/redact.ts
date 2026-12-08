import * as ort from "onnxruntime-node";
import sharp, { type OverlayOptions } from "sharp";
import { createWorker, type Worker } from "tesseract.js";
import os from "node:os";
import path from "node:path";
import { MAX_SIDE } from "./config";
import { MAX_QR_CODES, decodeQrCodes, type QrFinding } from "./qr";

// AIに送る前に、顔をぼかし、個人情報らしき文字を黒塗りする(magi-proto/redact.js の移植)。
// 隠しきれないおそれがある画像は needsHuman を立てる(その申請はAIに送らず担当者へ回す)。
// 読み取った文字そのもの(電話番号など)は返さない。記録に残るのは種類と件数だけ

// 同梱する検出モデル・言語データの場所(プロジェクト直下の magi-assets)。
// Vercel では next.config.ts の outputFileTracingIncludes で確認の関数にだけ同梱する
// (ここに置くのは、軽い config.ts から参照すると他の関数にも同梱されてしまうため)
const MAGI_ASSETS_DIR = path.join(process.cwd(), "magi-assets");
const FACE_MODEL_PATH = path.join(MAGI_ASSETS_DIR, "models", "face_detection_yunet_2023mar.onnx");
const TESSDATA_DIR = path.join(MAGI_ASSETS_DIR, "tessdata");

// 検出・OCR の前に縮める長辺(大きな画像で時間切れにならないように)。AIに送るのは別に MAX_SIDE まで縮める
const WORK_MAX_SIDE = 2000;
// OCR 1回の時間の上限(ミリ秒)。超えたら作業用スレッドを止め、次は作り直す
const OCR_TIMEOUT_MS = 10_000;

const SIZE = 640;
const SCORE_TH = 0.6;
const NMS_TH = 0.3;

// 小さい顔の対策: 全体に加えて、画像を重なりのあるタイルに分け、拡大して検出する
const TILE_GRIDS = [2, 3, 4];
const TILE_SCORE_TH = 0.4;

interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
  score: number;
}

interface TextHit {
  kind: string;
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface RedactResult {
  // 隠したあとの画像(JPEG、長辺 MAX_SIDE 以下)
  masked: Buffer;
  faces: number;
  // 黒塗りした文字の種類ごとの件数(例 { phone: 2, email: 1 })
  textKinds: Record<string, number>;
  // 読んだQRコード(種類とホスト名だけ。中身の全体は持たない)
  qr: { type: QrFinding["type"]; host: string | null; allowed: boolean }[];
  needsHuman: boolean;
  reasons: string[];
  ms: { face: number; ocr: number; total: number };
}

// ---- 顔検出 (YuNet 2023mar, 入力 1x3x640x640 BGR 0-255) ----
let facePromise: Promise<ort.InferenceSession> | undefined;
function faceSession() {
  if (!facePromise) {
    const p = ort.InferenceSession.create(FACE_MODEL_PATH);
    facePromise = p;
    // 読み込みに失敗したら、次の呼び出しで作り直す(温まったインスタンスで失敗のまま残さない)
    p.catch(() => {
      if (facePromise === p) facePromise = undefined;
    });
  }
  return facePromise;
}

// 打ち切られた(時間切れで結果を待たれなくなった)処理を、裏で続けないための確認
function throwIfAborted(signal?: AbortSignal) {
  if (signal?.aborted) throw new Error("隠す処理を打ち切りました");
}

async function detectFaces(buf: Buffer, W: number, H: number, signal?: AbortSignal): Promise<Box[]> {
  const all = await detectRegion(buf, { left: 0, top: 0, width: W, height: H }, SCORE_TH);
  for (const n of TILE_GRIDS) {
    throwIfAborted(signal);
    const tw = Math.ceil(W / n);
    const th = Math.ceil(H / n);
    const ox = Math.round(tw * 0.25);
    const oy = Math.round(th * 0.25);
    for (let gy = 0; gy < n; gy++) {
      for (let gx = 0; gx < n; gx++) {
        const left = Math.max(0, gx * tw - ox);
        const top = Math.max(0, gy * th - oy);
        const width = Math.min(W - left, tw + ox * 2);
        const height = Math.min(H - top, th + oy * 2);
        if (width < 2 || height < 2) continue;
        const found = await detectRegion(buf, { left, top, width, height }, TILE_SCORE_TH);
        // タイルで拾うのは小さい顔だけ。大きい顔はタイルの縁で切れて誤った大きな枠になるため、全体の検出に任せる
        all.push(
          ...found.filter(
            (b) =>
              b.w < width * 0.3 &&
              b.h < height * 0.3 &&
              b.x > left + 2 &&
              b.y > top + 2 &&
              b.x + b.w < left + width - 2 &&
              b.y + b.h < top + height - 2
          )
        );
      }
    }
  }
  return nms(all);
}

async function detectRegion(
  buf: Buffer,
  r: { left: number; top: number; width: number; height: number },
  th: number
): Promise<Box[]> {
  const scale = Math.min(SIZE / r.width, SIZE / r.height);
  const rw = Math.max(1, Math.min(SIZE, Math.round(r.width * scale)));
  const rh = Math.max(1, Math.min(SIZE, Math.round(r.height * scale)));
  const { data } = await sharp(buf)
    .removeAlpha()
    .extract(r)
    .resize(rw, rh)
    .extend({ right: SIZE - rw, bottom: SIZE - rh, background: { r: 0, g: 0, b: 0 } })
    .raw()
    .toBuffer({ resolveWithObject: true });
  const plane = SIZE * SIZE;
  const input = new Float32Array(3 * plane);
  for (let i = 0; i < plane; i++) {
    input[i] = data[i * 3 + 2]; // B
    input[plane + i] = data[i * 3 + 1]; // G
    input[2 * plane + i] = data[i * 3]; // R
  }
  const s = await faceSession();
  const out = await s.run({ input: new ort.Tensor("float32", input, [1, 3, SIZE, SIZE]) });
  const boxes: Box[] = [];
  for (const st of [8, 16, 32]) {
    const cols = SIZE / st;
    const rows = SIZE / st;
    const cls = out[`cls_${st}`].data as Float32Array;
    const obj = out[`obj_${st}`].data as Float32Array;
    const bb = out[`bbox_${st}`].data as Float32Array;
    for (let row = 0; row < rows; row++) {
      for (let c = 0; c < cols; c++) {
        const i = row * cols + c;
        const score = Math.sqrt(
          Math.min(Math.max(cls[i], 0), 1) * Math.min(Math.max(obj[i], 0), 1)
        );
        if (score < th) continue;
        const cx = (c + bb[i * 4]) * st;
        const cy = (row + bb[i * 4 + 1]) * st;
        const w = Math.exp(bb[i * 4 + 2]) * st;
        const h = Math.exp(bb[i * 4 + 3]) * st;
        boxes.push({
          x: r.left + (cx - w / 2) / scale,
          y: r.top + (cy - h / 2) / scale,
          w: w / scale,
          h: h / scale,
          score,
        });
      }
    }
  }
  return boxes;
}

function iou(a: Box, b: Box) {
  const x1 = Math.max(a.x, b.x);
  const y1 = Math.max(a.y, b.y);
  const x2 = Math.min(a.x + a.w, b.x + b.w);
  const y2 = Math.min(a.y + a.h, b.y + b.h);
  const inter = Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
  return inter / (a.w * a.h + b.w * b.h - inter);
}

function nms(boxes: Box[]) {
  boxes.sort((a, b) => b.score - a.score);
  const keep: Box[] = [];
  for (const b of boxes) if (keep.every((k) => iou(k, b) < NMS_TH)) keep.push(b);
  return keep;
}

// ---- 文字の個人情報 (OCR + 正規表現) ----
const PATTERNS: Record<string, RegExp> = {
  email: /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g,
  phone: /0\d{1,4}-?\d{1,4}-?\d{3,4}/g,
  studentId: /[A-Za-z][^\dA-Za-z]{0,2}\d{6}/g,
  postal: /〒?\d{3}-\d{4}/g,
  address: /(?:都|道|府|県).{0,12}?(?:市|区|町|村)|\d+丁目|番地/g,
};

// 読み違いに強い、ゆるい規則(多めに塗る側に倒す)
const FUZZY: Record<string, RegExp> = {
  // 数字が5個以上まとまっている所(電話・学籍番号・郵便番号の読み違い)。Z/O/o/l は数字の読み違いとみなす
  digits: /[\dZOol][\dZOol\-.\s]{4,}[\dZOol]/g,
  // @ やその読み違い、ドメインらしき語尾を含む語
  emailish: /\S*[@©⑧®]\S*|\S+\.(?:com|co|jp|net|org|ac)\b/gi,
};

const countDigits = (t: string) => (t.match(/\d/g) || []).length;

function normalize(t: string) {
  return t
    .replace(/[０-９Ａ-Ｚａ-ｚ＠．－]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
    .replace(/[‐ー−―–—]/g, "-");
}

let workerPromise: Promise<Worker> | undefined;
function ocrWorker() {
  // Vercel では /tmp 以外に書けないため、言語データは同梱したものを読み、キャッシュは書かない
  if (!workerPromise) {
    const p = createWorker(["jpn", "eng"], 1, {
      langPath: TESSDATA_DIR,
      cachePath: os.tmpdir(),
      cacheMethod: "none",
      gzip: false,
    });
    workerPromise = p;
    // 作れなかったら、次の呼び出しで作り直す
    p.catch(() => {
      if (workerPromise === p) workerPromise = undefined;
    });
  }
  return workerPromise;
}

// 渡された作業用スレッドを捨てる。共有の workerPromise がまだそれを指しているときだけ外して止める
// (別の確認がもう作り直した新しいスレッドを止めないため)。外すのは止める処理を待つ前に行う
async function discardWorker(p: Promise<Worker>) {
  if (workerPromise !== p) return;
  workerPromise = undefined;
  const w = await p.catch(() => null);
  await w?.terminate().catch(() => {});
}

// OCR の作業用スレッドを止める(確認用スクリプトの終了時に使う)。次の OCR で作り直す
export async function terminateRedactWorker() {
  if (workerPromise) await discardWorker(workerPromise);
}

// 読み取りを助けるための画像の変形。rot90 / rot-90 は縦書き(横倒しの英数字)を読むため
const VARIANTS = ["plain", "gray", "invert", "rot-12", "rot12", "rot90", "rot-90"];

// 担当者に回す判定のしきい値
const LOW_CONF = 60; // これ未満の確からしさの語を「読めていない」とみなす
const LOW_CONF_WORDS_MAX = 2; // 英数字を含む読めていない語がこれを超えたら担当者へ
const VERTICAL_WORDS_MIN = 2; // 90度回して確からしく読める英数字の語がこれ以上あれば縦書きありとみなす

interface OcrWord {
  text: string;
  confidence: number;
  bbox: { x0: number; y0: number; x1: number; y1: number };
}

async function detectPiiText(buf: Buffer, W: number, H: number, signal?: AbortSignal) {
  const hits: TextHit[] = [];
  const reasons: string[] = [];
  for (const v of VARIANTS) {
    throwIfAborted(signal);
    let img = sharp(buf).removeAlpha();
    let angle = 0;
    if (v === "gray") img = img.grayscale().normalise().threshold(150);
    if (v === "invert") img = img.grayscale().negate().normalise().threshold(150);
    if (v.startsWith("rot")) {
      angle = Number(v.slice(3));
      img = img.rotate(angle, { background: "#ffffff" });
    }
    const vbuf = await img.png().toBuffer();
    throwIfAborted(signal);
    const r = await ocrLines(vbuf);
    if (v === "plain") {
      const unread = r.words.filter(
        (w) => w.confidence < LOW_CONF && /[A-Za-z0-9@]/.test(w.text) && w.text.length >= 2
      );
      if (unread.length > LOW_CONF_WORDS_MAX) reasons.push(`読めていない英数字の語が${unread.length}個`);
    }
    if (Math.abs(angle) === 90) {
      const sure = r.words.filter((w) => w.confidence >= 80 && /[A-Za-z0-9@]{3,}/.test(w.text));
      if (sure.length >= VERTICAL_WORDS_MIN && !reasons.some((x) => x.startsWith("縦書き"))) {
        reasons.push(`縦書きの英数字あり(${sure.length}語)`);
      }
    }
    for (const h of r.hits) hits.push(angle ? unrotate(h, angle, W, H) : h);
  }
  return { hits, needsHuman: reasons.length > 0, reasons };
}

// 回した画像の上の枠を、元の画像の座標の枠(4隅を囲む軸平行の枠)に戻す
function unrotate(h: TextHit, angle: number, W: number, H: number): TextHit {
  const rad = (angle * Math.PI) / 180;
  const cos = Math.abs(Math.cos(rad));
  const sin = Math.abs(Math.sin(rad));
  const RW = W * cos + H * sin;
  const RH = W * sin + H * cos;
  const corners = [
    [h.x, h.y],
    [h.x + h.w, h.y],
    [h.x, h.y + h.h],
    [h.x + h.w, h.y + h.h],
  ];
  const pts = corners.map(([x, y]) => {
    const dx = x - RW / 2;
    const dy = y - RH / 2;
    const c = Math.cos(-rad);
    const s = Math.sin(-rad);
    return [dx * c - dy * s + W / 2, dx * s + dy * c + H / 2];
  });
  const xs = pts.map((p) => p[0]);
  const ys = pts.map((p) => p[1]);
  const x = Math.min(...xs);
  const y = Math.min(...ys);
  return { ...h, x, y, w: Math.max(...xs) - x, h: Math.max(...ys) - y };
}

async function ocrLines(buf: Buffer): Promise<{ hits: TextHit[]; words: OcrWord[] }> {
  const workerP = ocrWorker();
  const worker = await workerP;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("OCR が時間内に終わりませんでした")), OCR_TIMEOUT_MS);
  });
  let data;
  try {
    ({ data } = await Promise.race([worker.recognize(buf, {}, { blocks: true, text: true }), timeout]));
  } catch (err) {
    // 止まったままの作業用スレッドを残さない(このとき使ったスレッドだけを捨てる)
    await discardWorker(workerP);
    throw err;
  } finally {
    clearTimeout(timer);
  }
  const hits: TextHit[] = [];
  const words: OcrWord[] = [];
  for (const block of data.blocks ?? []) {
    for (const para of block.paragraphs) {
      for (const line of para.lines) {
        words.push(...line.words);
        // 行の文字列を空白なしでつなぎ、文字の位置→単語の対応を持つ
        let s = "";
        const owner: number[] = [];
        line.words.forEach((w, wi) => {
          const t = normalize(w.text);
          for (let k = 0; k < t.length; k++) owner.push(wi);
          s += t;
        });
        // OCRが「-」を漢数字の「一」と読むことがあるので、数字の間なら「-」に戻す(長さは変えない)
        s = s.replace(/(?<=\d)一(?=\d)/g, "-");
        for (const [kind, re] of [...Object.entries(PATTERNS), ...Object.entries(FUZZY)]) {
          re.lastIndex = 0;
          let m: RegExpExecArray | null;
          while ((m = re.exec(s))) {
            if (m[0].length === 0) {
              re.lastIndex++;
              continue;
            }
            if (kind === "digits" && countDigits(m[0]) < 5) continue;
            // 住所は行ごと塗る。それ以外は一致した単語だけ
            const ws =
              kind === "address"
                ? line.words
                : [...new Set(owner.slice(m.index, m.index + m[0].length))].map((i) => line.words[i]);
            if (ws.length === 0) continue;
            const x0 = Math.min(...ws.map((w) => w.bbox.x0));
            const y0 = Math.min(...ws.map((w) => w.bbox.y0));
            const x1 = Math.max(...ws.map((w) => w.bbox.x1));
            const y1 = Math.max(...ws.map((w) => w.bbox.y1));
            const padX = (y1 - y0) * 0.8;
            const padY = (y1 - y0) * 0.25;
            hits.push({ kind, x: x0 - padX, y: y0 - padY, w: x1 - x0 + padX * 2, h: y1 - y0 + padY * 2 });
          }
        }
      }
    }
  }
  return { hits, words };
}

// ---- 隠す ----
// input は画像のバイト列(PNG / JPEG / WebP)。EXIF の向きを直してから処理する
// signal が中止されたら、段階の切れ目で処理をやめる(時間切れで待たれなくなった処理を裏で続けない)
export async function redactImage(input: Buffer, signal?: AbortSignal): Promise<RedactResult> {
  const t0 = Date.now();
  const inputMeta = await sharp(input).metadata();
  // 動く WebP・APNG などは1コマ目しか確かめられないので、担当者へ回す
  const animated = (inputMeta.pages ?? 1) > 1;
  const raw = await sharp(input)
    .rotate()
    .resize(WORK_MAX_SIDE, WORK_MAX_SIDE, { fit: "inside", withoutEnlargement: true })
    .png()
    .toBuffer();
  const meta = await sharp(raw).metadata();
  const W = meta.width ?? 0;
  const H = meta.height ?? 0;
  if (W < 8 || H < 8) throw new Error("画像の大きさを読み取れませんでした");

  const clamp = (b: { x: number; y: number; w: number; h: number }) => {
    const x = Math.min(W - 1, Math.max(0, Math.floor(b.x)));
    const y = Math.min(H - 1, Math.max(0, Math.floor(b.y)));
    return {
      left: x,
      top: y,
      width: Math.max(1, Math.min(W - x, Math.ceil(b.w))),
      height: Math.max(1, Math.min(H - y, Math.ceil(b.h))),
    };
  };
  const blackBox = (b: { x: number; y: number; w: number; h: number }): OverlayOptions => {
    const r = clamp(b);
    return {
      input: { create: { width: r.width, height: r.height, channels: 3, background: "#000" } },
      left: r.left,
      top: r.top,
    };
  };

  // QRコードを先に読み、その範囲を黒く塗ってから顔検出・OCR にかける。
  // 許可リスト内のものも塗る(中身をAIに読ませない。照合はこちらで済ませてある)。
  // 先に塗るのは、QRコードの模様を OCR が「読めない英数字」と取り違えて担当者行きにしないため
  throwIfAborted(signal);
  const qrCodes = await decodeQrCodes(raw, W, H);
  const buf =
    qrCodes.length > 0 ? await sharp(raw).composite(qrCodes.map((c) => blackBox(c.box))).png().toBuffer() : raw;

  const tFace0 = Date.now();
  throwIfAborted(signal);
  const faces = await detectFaces(buf, W, H, signal);
  const tFace = Date.now() - tFace0;
  const tOcr0 = Date.now();
  const pii = await detectPiiText(buf, W, H, signal);
  const hits = pii.hits;
  const tOcr = Date.now() - tOcr0;
  const reasons = [...pii.reasons];
  if (animated) reasons.push("動く画像(複数コマ)");
  const blockedQr = qrCodes.filter((c) => !c.allowed);
  if (blockedQr.length > 0) reasons.push(`許可リスト外のQRコード ${blockedQr.length}件`);
  if (qrCodes.length >= MAX_QR_CODES) reasons.push(`QRコードが多い(${MAX_QR_CODES}件以上。読み残しを塗れないおそれ)`);
  const needsHuman = reasons.length > 0;

  const layers: OverlayOptions[] = [];
  for (const f of faces) {
    const r = clamp({ x: f.x - f.w * 0.15, y: f.y - f.h * 0.15, w: f.w * 1.3, h: f.h * 1.3 });
    const patch = await sharp(buf)
      .extract(r)
      .blur(Math.max(8, r.width / 6))
      .toBuffer();
    layers.push({ input: patch, left: r.left, top: r.top });
  }
  const textKinds: Record<string, number> = {};
  for (const h of hits) {
    layers.push(blackBox(h));
    textKinds[h.kind] = (textKinds[h.kind] ?? 0) + 1;
  }
  // 検出は元の解像度で行い、隠したあとでAIに送る大きさ(長辺 MAX_SIDE)まで縮める。
  // 顔検出が拾えない遠くの小さな顔を、誰だか見分けられない大きさにするため
  const composited = await sharp(buf).composite(layers).png().toBuffer();
  const masked = await sharp(composited)
    .resize(MAX_SIDE, MAX_SIDE, { fit: "inside", withoutEnlargement: true })
    .jpeg({ quality: 85 })
    .toBuffer();
  return {
    masked,
    faces: faces.length,
    textKinds,
    qr: qrCodes.map((c) => ({ type: c.type, host: c.host, allowed: c.allowed })),
    needsHuman,
    reasons,
    ms: { face: tFace, ocr: tOcr, total: Date.now() - t0 },
  };
}
