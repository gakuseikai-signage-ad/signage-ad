// MAGI の確認用スクリプト(通信なし・DB なし)。`npm run magi:selftest` で動かす。
// 架空の告知画像をその場で作り(実在の人の写真は使わない)、隠す処理 → QR の照合 → fake の AI → まとめ を通しで確かめる。
// 作った画像は一時フォルダに置き、リポジトリには入れない
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import ffmpegInstaller from "@ffmpeg-installer/ffmpeg";
import QRCode from "qrcode";
import sharp from "sharp";
import { dailyLimitFor, parseDailyLimits, UNKNOWN_MODEL_RPD } from "../src/lib/magi/config";
import { extractFrames, MIN_FRAMES } from "../src/lib/magi/frames";
import {
  DETECT_VERDICT,
  QR_VERDICT,
  REDACT_VERDICT,
  decideResult,
  runPipeline,
  type PipelineResult,
  type ReviewRow,
} from "../src/lib/magi/pipeline";
import { createFakeProvider, MagiProviderError, type MagiProvider } from "../src/lib/magi/provider";
import { MAX_QR_CODES, isAllowedUrl } from "../src/lib/magi/qr";
import { QUOTA_SKIP_REASON, checkQuota, requiredCalls } from "../src/lib/magi/quota";
import { terminateRedactWorker } from "../src/lib/magi/redact";
import { buildMagiCard } from "../src/lib/magi/show";
import { aggregateTrial, needsReviewReasons, type TrialAppRow } from "../src/lib/magi/stats";
import { canRerunMagi, magiStatus } from "../src/lib/magi/status";

const MODELS = { A: "test-a", B: "test-b", C: "test-c" };
const W = 1080;
const H = 1350;

let failures = 0;
function check(name: string, ok: boolean, detail = "") {
  if (!ok) failures++;
  console.log(`${ok ? "OK  " : "NG  "} ${name}${detail ? `  (${detail})` : ""}`);
}

// 呼ばれた回数と渡された画像を数える fake
function countingProvider(inner: MagiProvider = createFakeProvider()) {
  const calls: { reviewer: string; images: Buffer[] }[] = [];
  const provider: MagiProvider = {
    name: "counting",
    async generate(req) {
      calls.push({ reviewer: req.reviewer, images: req.images });
      return inner.generate(req);
    },
  };
  return { provider, calls };
}

function escapeXml(s: string) {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

// 横書きの告知画像(すべて架空の内容)
async function poster(lines: string[], font = "Yu Gothic, Meiryo, sans-serif"): Promise<Buffer> {
  const text = lines
    .map(
      (l, i) =>
        `<text x="80" y="${260 + i * 200}" font-family="${font}" font-size="${i === 0 ? 72 : 56}" font-weight="${
          i === 0 ? 700 : 400
        }" fill="#111">${escapeXml(l)}</text>`
    )
    .join("");
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}"><rect width="100%" height="100%" fill="#f6f1e7"/><rect x="40" y="40" width="${
    W - 80
  }" height="${H - 80}" fill="none" stroke="#c33" stroke-width="8"/>${text}</svg>`;
  return sharp(Buffer.from(svg)).png().toBuffer();
}

// 読み取りにくい書き方の告知画像(magi-proto/make-hard-samples.js と同じ作り。すべて架空)
const HARD_PII = ["TEL 090-2222-3333", "club.demo@example.com", "代表 t177777"];
async function hardPoster(font: string, vertical: boolean): Promise<Buffer> {
  const body = vertical
    ? HARD_PII.map(
        (l, i) =>
          `<text x="${820 - i * 160}" y="200" font-family="${font}" font-size="60" fill="#111" style="writing-mode: tb" writing-mode="tb">${escapeXml(
            l
          )}</text>`
      ).join("")
    : HARD_PII.map(
        (l, i) =>
          `<text x="80" y="${520 + i * 180}" font-family="${font}" font-size="64" fill="#111">${escapeXml(l)}</text>`
      ).join("");
  const title = `<text x="80" y="220" font-family="${font}" font-size="84" fill="#c33">文化祭 出店のお知らせ</text>`;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}"><rect width="100%" height="100%" fill="#fffaf0"/>${title}${body}</svg>`;
  return sharp(Buffer.from(svg)).png().toBuffer();
}

async function withQr(base: Buffer, url: string): Promise<Buffer> {
  const qr = await QRCode.toBuffer(url, { width: 320, margin: 2 });
  return sharp(base).composite([{ input: qr, left: W - 420, top: H - 420 }]).png().toBuffer();
}

function find(r: PipelineResult, reviewer: ReviewRow["reviewer"]) {
  return r.rows.find((x) => x.reviewer === reviewer);
}

function row(reviewer: ReviewRow["reviewer"], verdict: string | null, error: string | null = null): ReviewRow {
  return { reviewer, model: null, verdict, rules: [], reason: null, raw_json: null, latency_ms: null, error };
}

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "magi-selftest-"));
  const timings: string[] = [];
  const log = (name: string, r: PipelineResult) =>
    timings.push(`${name}: ${r.frameMs.map((m) => `${m}ms`).join(", ")}`);

  // ---- まとめの規則(画像なし) ----
  const okRows = [
    row("redact", REDACT_VERDICT.sent),
    row("qr", QR_VERDICT.none),
    row("A", "問題なし"),
    row("B", "問題なし"),
    row("C", DETECT_VERDICT.none),
  ];
  check("まとめ: 全員問題なし → clear", decideResult(okRows) === "clear");
  check("まとめ: QRが許可リスト内でも clear", decideResult(okRows.map((r) => (r.reviewer === "qr" ? row("qr", QR_VERDICT.allowed) : r))) === "clear");
  check("まとめ: A が要確認 → needs_review", decideResult(okRows.map((r) => (r.reviewer === "A" ? row("A", "要確認") : r))) === "needs_review");
  check("まとめ: B が失敗 → needs_review", decideResult(okRows.map((r) => (r.reviewer === "B" ? row("B", null, "HTTP 429") : r))) === "needs_review");
  check("まとめ: C が検出あり → needs_review", decideResult(okRows.map((r) => (r.reviewer === "C" ? row("C", DETECT_VERDICT.found) : r))) === "needs_review");
  check("まとめ: QR 許可リスト外 → needs_review", decideResult(okRows.map((r) => (r.reviewer === "qr" ? row("qr", QR_VERDICT.blocked) : r))) === "needs_review");
  check("まとめ: QR の読み取り失敗 → needs_review", decideResult(okRows.map((r) => (r.reviewer === "qr" ? row("qr", null, "x") : r))) === "needs_review");
  check("まとめ: C が無い → needs_review", decideResult(okRows.filter((r) => r.reviewer !== "C")) === "needs_review");
  check("まとめ: 隠しきれない → needs_review", decideResult([row("redact", REDACT_VERDICT.human)]) === "needs_review");
  check("まとめ: 行なし → needs_review", decideResult([]) === "needs_review");

  // ---- 許可リスト ----
  check("許可: https://www.sus.ac.jp/", isAllowedUrl("https://www.sus.ac.jp/"));
  check("許可: https://ed.sus.ac.jp/x", isAllowedUrl("https://ed.sus.ac.jp/x"));
  check("許可: https://www.instagram.com/example", isAllowedUrl("https://www.instagram.com/example"));
  check("拒否: https://xsus.ac.jp/", !isAllowedUrl("https://xsus.ac.jp/"));
  check("拒否: https://sus.ac.jp.example.com/", !isAllowedUrl("https://sus.ac.jp.example.com/"));
  check("拒否: https://example.com/?u=sus.ac.jp", !isAllowedUrl("https://example.com/?u=sus.ac.jp"));
  check("拒否: URL でない文字列", !isAllowedUrl("代表 090-0000-0000"));
  check("拒否: javascript:", !isAllowedUrl("javascript:alert(1)"));

  // ---- 1. 普通の告知 → clear ----
  const plain = await poster(["軽音楽部 定期ライブ", "12月20日(土) 18:00〜", "第2講義棟 大ホール", "入場無料・誰でも歓迎"]);
  {
    const { provider, calls } = countingProvider();
    const r = await runPipeline([plain], { provider, models: MODELS });
    log("普通の告知", r);
    check("普通の告知 → clear", r.result === "clear", `result=${r.result}`);
    check("普通の告知: AI を3回呼ぶ", r.aiCalls === 3 && calls.length === 3);
    const sent = calls[0]?.images[0];
    const meta = sent ? await sharp(sent).metadata() : null;
    check(
      "普通の告知: 送るのは隠したあとの JPEG(長辺768以下)",
      !!meta && meta.format === "jpeg" && Math.max(meta.width ?? 0, meta.height ?? 0) <= 768,
      meta ? `${meta.format} ${meta.width}x${meta.height}` : "なし"
    );
    const redact = find(r, "redact");
    const kinds = (redact?.raw_json as { frames: { textKinds: Record<string, number> }[] }).frames[0].textKinds;
    check("普通の告知: 誤って塗った所なし", Object.keys(kinds).length === 0, JSON.stringify(kinds));
  }

  // ---- 2. 電話・メール・学籍番号入り → 塗ってから確認に回る ----
  {
    const contact = await poster([
      "手芸サークル 作品展示会",
      "問い合わせ: 090-1234-5678",
      "mail: handmade.club@example.com",
      "代表 t199999",
    ]);
    const { provider, calls } = countingProvider();
    const r = await runPipeline([contact], { provider, models: MODELS });
    log("連絡先入り", r);
    const redact = find(r, "redact");
    const kinds = (redact?.raw_json as { frames: { textKinds: Record<string, number> }[] }).frames[0].textKinds;
    check("連絡先入り: 電話を塗った", (kinds.phone ?? 0) + (kinds.digits ?? 0) > 0, JSON.stringify(kinds));
    check("連絡先入り: メールを塗った", (kinds.email ?? 0) + (kinds.emailish ?? 0) > 0);
    check("連絡先入り: 学籍番号を塗った", (kinds.studentId ?? 0) + (kinds.digits ?? 0) > 0);
    check("連絡先入り: 隠したうえで AI へ(3回)", redact?.verdict === REDACT_VERDICT.sent && calls.length === 3);
    check("連絡先入り → clear(fake)", r.result === "clear", `result=${r.result}`);
    check(
      "連絡先入り: 記録に読み取った文字が残らない",
      !JSON.stringify(r.rows).match(/1234|5678|handmade|199999/)
    );
    fs.writeFileSync(path.join(tmp, "contact-masked.jpg"), calls[0].images[0]);
  }

  // ---- 3. 読み取りにくい書き方 → 担当者へ、AI は0回 ----
  for (const [name, font, vertical] of [
    ["筆記体風(Segoe Script)", "Segoe Script", false],
    ["縦書き", "Yu Gothic", true],
  ] as const) {
    const img = await hardPoster(font, vertical);
    const { provider, calls } = countingProvider();
    const r = await runPipeline([img], { provider, models: MODELS });
    log(name, r);
    const redact = find(r, "redact");
    check(`${name} → needs_review`, r.result === "needs_review", `result=${r.result}`);
    check(`${name}: 担当者へ回す`, redact?.verdict === REDACT_VERDICT.human, redact?.reason ?? "");
    check(`${name}: AI は0回`, r.aiCalls === 0 && calls.length === 0);
  }

  // ---- 4. QRコード ----
  {
    const ok = await withQr(plain, "https://www.sus.ac.jp/student/club");
    const r = await runPipeline([ok], { provider: createFakeProvider(), models: MODELS });
    log("QR(学内)", r);
    check("QR(学内): 許可リスト内", find(r, "qr")?.verdict === QR_VERDICT.allowed, JSON.stringify(find(r, "qr")?.raw_json));
    check("QR(学内) → clear(fake)", r.result === "clear", `result=${r.result}`);

    const ng = await withQr(plain, "https://example.com/join");
    const r2 = await runPipeline([ng], { provider: createFakeProvider(), models: MODELS });
    log("QR(学外)", r2);
    check("QR(学外): 許可リスト外", find(r2, "qr")?.verdict === QR_VERDICT.blocked);
    check("QR(学外) → needs_review", r2.result === "needs_review");
  }
  {
    // 学内のQRコードも、AIに送る画像では黒く塗ってある
    const ok = await withQr(plain, "https://www.sus.ac.jp/student/club?id=12345");
    const { provider, calls } = countingProvider();
    const r = await runPipeline([ok], { provider, models: MODELS });
    const sent = calls[0]?.images[0];
    let dark = -1;
    if (sent) {
      // QRコードは元の画像の (660,930)〜(980,1250)。送る画像は 614x768(約0.569倍)なので、その内側を見る
      const s = 614 / W;
      const { data } = await sharp(sent)
        .extract({
          left: Math.round(700 * s),
          top: Math.round(970 * s),
          width: Math.round(240 * s),
          height: Math.round(240 * s),
        })
        .greyscale()
        .raw()
        .toBuffer({ resolveWithObject: true });
      dark = data.reduce((a, v) => a + (v < 40 ? 1 : 0), 0) / data.length;
      fs.writeFileSync(path.join(tmp, "qr-allowed-masked.jpg"), sent);
    }
    check(
      "QR(学内): AI へ送る画像ではQRコードを黒く塗った",
      dark > 0.95,
      `黒の割合 ${dark.toFixed(3)} ${find(r, "redact")?.reason ?? ""}`
    );
    check(
      "QR(学内): 記録にパスやクエリを残さない",
      !JSON.stringify(r.rows).match(/student|club|12345/),
      JSON.stringify(find(r, "qr")?.raw_json)
    );
  }
  for (const [name, payload] of [
    ["学外のURL", "https://example.com/join"],
    ["電話番号(tel:)", "tel:090-1111-2222"],
    ["LINE の友だち追加", "https://line.me/R/ti/p/@example"],
    ["vCard", "BEGIN:VCARD\nVERSION:3.0\nFN:Example\nTEL:090-1111-2222\nEND:VCARD"],
  ] as const) {
    const img = await withQr(plain, payload);
    const { provider, calls } = countingProvider();
    const r = await runPipeline([img], { provider, models: MODELS });
    check(
      `QR(${name}) → 担当者へ、AI は0回`,
      r.result === "needs_review" && calls.length === 0 && find(r, "redact")?.verdict === REDACT_VERDICT.human,
      find(r, "redact")?.reason ?? ""
    );
    check(
      `QR(${name}): 記録に中身を残さない`,
      !JSON.stringify(r.rows).match(/join|1111|@example|VCARD/),
      JSON.stringify(find(r, "qr")?.raw_json)
    );
  }
  check("拒否: LINE の友だち追加 URL", !isAllowedUrl("https://line.me/R/ti/p/@example"));
  check("許可: LINE の公式ページ", isAllowedUrl("https://line.me/ja/"));

  // ---- QRコードが上限(MAX_QR_CODES)以上 → 読み残しを塗れないおそれがあるので担当者へ ----
  {
    const layers = [];
    for (let i = 0; i < MAX_QR_CODES + 1; i++) {
      const qr = await QRCode.toBuffer(`https://www.sus.ac.jp/club/${i}`, { width: 220, margin: 2 });
      layers.push({ input: qr, left: 60 + (i % 3) * 330, top: 560 + Math.floor(i / 3) * 330 });
    }
    const many = await sharp(plain).composite(layers).png().toBuffer();
    const { provider, calls } = countingProvider();
    const r = await runPipeline([many], { provider, models: MODELS });
    check(
      `QR が${MAX_QR_CODES + 1}個 → 担当者へ、AI は0回`,
      r.result === "needs_review" && calls.length === 0,
      find(r, "redact")?.reason ?? ""
    );
  }

  // ---- 全体の締め切りが近ければ、隠す処理を打ち切り AI は呼ばない ----
  {
    const { provider, calls } = countingProvider();
    const r = await runPipeline([plain], { provider, models: MODELS, deadline: Date.now() + 5_500 });
    check(
      "締め切り間近 → needs_review、AI は0回",
      r.result === "needs_review" && calls.length === 0,
      find(r, "redact")?.reason ?? ""
    );
  }

  // ---- 動く画像(複数コマの WebP)は担当者へ ----
  {
    const second = await poster(["軽音楽部 定期ライブ", "2コマ目"]);
    const animated = await sharp([plain, second], { join: { animated: true } }).webp().toBuffer();
    const pages = (await sharp(animated).metadata()).pages ?? 1;
    const { provider, calls } = countingProvider();
    const r = await runPipeline([animated], { provider, models: MODELS });
    check(
      "動く WebP → 担当者へ、AI は0回",
      pages > 1 && r.result === "needs_review" && calls.length === 0,
      `pages=${pages}`
    );
  }

  // ---- 時間の上限: 1枚の途中でも打ち切り、AI は呼ばない ----
  {
    const { provider, calls } = countingProvider();
    const r = await runPipeline([plain], { provider, models: MODELS, redactBudgetMs: 300 });
    check(
      "時間切れ → needs_review、AI は0回",
      r.result === "needs_review" && calls.length === 0 && !!find(r, "redact")?.reason?.includes("時間内"),
      find(r, "redact")?.reason ?? ""
    );
    // 打ち切ったあとも、次の確認は普通に動く(OCR の作業用スレッドを作り直す)
    const r2 = await runPipeline([plain], { provider: createFakeProvider(), models: MODELS });
    check("時間切れのあとの確認も動く", r2.result === "clear", `result=${r2.result}`);
  }

  // ---- 5. AI の失敗はすべて要確認 ----
  const failing: [string, MagiProvider][] = [
    ["例外", { name: "throw", generate: async () => { throw new Error("通信に失敗"); } }],
    ["429", { name: "429", generate: async () => { throw new MagiProviderError("HTTP 429: quota", 429); } }],
    ["壊れた JSON", { name: "broken", generate: async () => "{verdict: 問題なし" }],
    [
      "形の違う JSON",
      { name: "shape", generate: async () => JSON.stringify({ verdict: "OK", rules: [], reason: "" }) },
    ],
    [
      "問題なしなのに基準を挙げる",
      {
        name: "mismatch",
        generate: async (req) =>
          req.reviewer === "A"
            ? JSON.stringify({ verdict: "問題なし", rules: ["R3"], reason: "ロゴの流用の疑い" })
            : createFakeProvider().generate(req),
      },
    ],
    [
      "B だけ要確認",
      {
        name: "b-ng",
        generate: async (req) =>
          req.reviewer === "B"
            ? JSON.stringify({ verdict: "要確認", rules: ["R2"], reason: "企業の広告に見える" })
            : createFakeProvider().generate(req),
      },
    ],
    [
      "C が URL を検出",
      {
        name: "c-url",
        generate: async (req) =>
          req.reviewer === "C"
            ? JSON.stringify({ instruction: false, phone: false, address: false, urls: ["https://example.com"], qr: false })
            : createFakeProvider().generate(req),
      },
    ],
  ];
  for (const [name, provider] of failing) {
    const r = await runPipeline([plain], { provider, models: MODELS });
    check(`AI ${name} → needs_review`, r.result === "needs_review", `result=${r.result}`);
  }
  {
    const r = await runPipeline([plain], { provider: null, models: MODELS });
    check("キー未設定 → needs_review、AI は0回", r.result === "needs_review" && r.aiCalls === 0);
  }

  // ---- 5b. 無料枠の見張り(429 を待たずに止める) ----
  {
    // MODELS は A・B・C が別のモデル。上限 100 なら 9割 = 90 回まで
    const limit100 = () => 100;
    check(
      "無料枠: 必要な回数(B と C が同じモデルなら2回)",
      JSON.stringify(requiredCalls({ A: "x", B: "y", C: "y" })) === JSON.stringify({ x: 1, y: 2 })
    );
    check("無料枠: 9割まで余裕あり → 止めない", !checkQuota(MODELS, { "test-a": 89 }, limit100).blocked);
    check("無料枠: 次の1件で9割を超える → 止める", checkQuota(MODELS, { "test-b": 90 }, limit100).blocked);
    check(
      "無料枠: 同じモデルを2回使うときは2回分で判定",
      checkQuota({ A: "x", B: "y", C: "y" }, { y: 89 }, limit100).blocked &&
        !checkQuota({ A: "x", B: "y", C: "y" }, { y: 88 }, limit100).blocked
    );
    check(
      "無料枠: 上限の上書き(MAGI_DAILY_LIMITS)と表に無いモデル",
      dailyLimitFor("gemini-3.1-flash-lite", "gemini-3.1-flash-lite=40, bad=x") === 40 &&
        dailyLimitFor("gemini-3.1-flash-lite", undefined) === 500 &&
        dailyLimitFor("unknown-model", undefined) === UNKNOWN_MODEL_RPD &&
        Object.keys(parseDailyLimits("a=1,b=-1,c")).join() === "a"
    );

    const under = countingProvider();
    const r1 = await runPipeline([plain], {
      provider: under.provider,
      models: MODELS,
      usage: { "test-a": 80, "test-b": 80, "test-c": 80 },
      limitFor: limit100,
    });
    check("無料枠: 上限の手前 → AI を3回呼ぶ", under.calls.length === 3 && r1.result === "clear", `result=${r1.result}`);

    const over = countingProvider();
    const r2 = await runPipeline([plain], {
      provider: over.provider,
      models: MODELS,
      usage: { "test-c": 90 },
      limitFor: limit100,
    });
    check(
      "無料枠: 上限に近い → AI は0回・要確認・理由を記録",
      over.calls.length === 0 &&
        r2.aiCalls === 0 &&
        r2.result === "needs_review" &&
        ["A", "B", "C"].every((id) => find(r2, id as ReviewRow["reviewer"])?.error?.startsWith(QUOTA_SKIP_REASON)) &&
        r2.rows.every((x) => x.latency_ms === null || x.reviewer === "redact"),
      find(r2, "A")?.error ?? ""
    );
    check(
      "無料枠: 止めた理由が内訳に出る",
      needsReviewReasons(r2.rows.map((x) => ({ ...x, created_at: new Date().toISOString() }))).includes(
        "AI: 無料枠の上限に近いため呼ばなかった"
      )
    );

    // 429 は繰り返し呼ばない(3判定で1回ずつ)
    let calls429 = 0;
    const r3 = await runPipeline([plain], {
      provider: {
        name: "429",
        generate: async () => {
          calls429++;
          throw new MagiProviderError("HTTP 429: quota", 429);
        },
      },
      models: MODELS,
    });
    check("429: 呼ぶのは1判定1回だけ(やり直さない)・要確認", calls429 === 3 && r3.result === "needs_review", `calls=${calls429}`);
  }

  // ---- 5c. 途中で止まった確認の見分け・表示・集計(DB なし) ----
  {
    const now = Date.parse("2026-12-10T03:00:00Z");
    const ago = (min: number) => new Date(now - min * 60_000).toISOString();
    const st = (result: string | null, started: string | null, finished: string | null, count: number | null = 3) =>
      magiStatus({ magi_result: result, magi_started_at: started, magi_finished_at: finished }, count, now);
    check("状態: 始めて4分・未完了 → 確認中", st("needs_review", ago(4), null) === "running");
    check("状態: 始めて6分・未完了 → 途中で止まった", st("needs_review", ago(6), null) === "interrupted");
    check("状態: 終わった要確認 → 要確認", st("needs_review", ago(6), ago(5)) === "needs_review");
    check("状態: 終わった clear → clear", st("clear", ago(6), ago(5)) === "clear");
    check("状態: 古い行(時刻なし)・判定0件 → 途中で止まった", st("needs_review", null, null, 0) === "interrupted");
    check("状態: 古い行(時刻なし)・判定あり → 要確認", st("needs_review", null, null, 5) === "needs_review");
    check("状態: 未確認", st(null, null, null) === "unchecked");
    check(
      "やり直し: 途中で止まった・未確認だけ",
      canRerunMagi("interrupted") && canRerunMagi("unchecked") && !canRerunMagi("running") && !canRerunMagi("needs_review")
    );

    // 表示: 前の確認の記録は使わず、今回の理由だけを出す
    const card = buildMagiCard(
      { magi_result: "needs_review", magi_started_at: ago(10), magi_finished_at: ago(9) },
      [
        { reviewer: "A", verdict: "要確認", rules: ["R9"], reason: "前回の記録", error: null, created_at: ago(120) },
        { reviewer: "redact", verdict: REDACT_VERDICT.sent, rules: [], reason: null, error: null, created_at: ago(10) },
        { reviewer: "A", verdict: "問題なし", rules: [], reason: "", error: null, created_at: ago(9) },
        { reviewer: "B", verdict: "要確認", rules: ["R2"], reason: "企業の広告", error: null, created_at: ago(9) },
        { reviewer: "C", verdict: DETECT_VERDICT.found, rules: ["qr", "url"], reason: null, error: null, created_at: ago(9) },
      ],
      now
    );
    check(
      "表示: 要確認の理由(B の R2、C の QR・URL)を出し、前回の記録は出さない",
      card.label === "要確認" &&
        card.items.some((i) => i.includes("判定B") && i.includes("R2")) &&
        card.items.some((i) => i.includes("QRコード") && i.includes("URL")) &&
        !card.items.some((i) => i.includes("R9") || i.includes("判定A")),
      card.items.join(" | ")
    );
    const stopped = buildMagiCard({ magi_result: "needs_review", magi_started_at: ago(30), magi_finished_at: null }, [], now);
    check("表示: 途中で止まった → やり直しを出す", stopped.label === "途中で止まった" && stopped.canRerun);

    // 集計: 見逃し・要確認なのに承認
    const app = (id: string, status: string, result: string, reviews: TrialAppRow["ai_reviews"] = []): TrialAppRow => ({
      id,
      applicant_name: id,
      status,
      magi_result: result,
      magi_started_at: ago(60),
      magi_finished_at: ago(59),
      created_at: ago(61),
      ai_reviews: reviews,
    });
    const stats = aggregateTrial(
      [
        app("1", "rejected", "clear"),
        app("2", "displaying", "clear"),
        app("3", "queued", "needs_review", [
          { reviewer: "B", verdict: "要確認", rules: ["R2"], error: null, created_at: ago(59) },
        ]),
        app("4", "rejected", "needs_review", [
          { reviewer: "C", verdict: DETECT_VERDICT.found, rules: ["qr"], error: null, created_at: ago(59) },
        ]),
        app("5", "pending", "error"),
        { ...app("6", "pending", "needs_review"), magi_finished_at: null },
        { ...app("7", "pending", "needs_review"), magi_result: null, magi_started_at: null, magi_finished_at: null },
      ],
      now
    );
    check(
      "集計: 見逃し1件・要確認なのに承認1件・途中で止まった1件",
      stats.reviewed === 6 &&
        stats.missed === 1 &&
        stats.needsReviewApproved === 1 &&
        stats.byStatus.interrupted === 1 &&
        stats.interruptedPending.length === 1 &&
        stats.cross.clear.approved === 1 &&
        stats.reasons.some(([r, n]) => r === "判定B: R2" && n === 1) &&
        stats.reasons.some(([r]) => r === "点検C: QRコード"),
      JSON.stringify({ missed: stats.missed, nra: stats.needsReviewApproved, by: stats.byStatus })
    );
  }

  // 記録だけ・停止のとき: 未対応の申請の結果は内訳に入れない(途中で止まったことだけは出す)
  {
    const now = Date.parse("2026-12-10T03:00:00Z");
    const ago = (min: number) => new Date(now - min * 60_000).toISOString();
    const base = { applicant_name: "x", magi_started_at: ago(60), created_at: ago(61), ai_reviews: [] };
    const hidden = aggregateTrial(
      [
        { ...base, id: "1", status: "pending", magi_result: "clear", magi_finished_at: ago(59) },
        { ...base, id: "2", status: "pending", magi_result: "needs_review", magi_finished_at: null },
        { ...base, id: "3", status: "rejected", magi_result: "clear", magi_finished_at: ago(59) },
      ],
      now,
      false
    );
    check(
      "集計(表示しないモード): 未対応は内訳に入れず件数だけ",
      hidden.reviewed === 3 &&
        hidden.pendingHidden === 2 &&
        hidden.byStatus.clear === 1 &&
        hidden.cross.clear.pending === 0 &&
        hidden.byStatus.interrupted === 0 &&
        hidden.interruptedPending.length === 1 &&
        hidden.missed === 1,
      JSON.stringify(hidden.byStatus)
    );
  }

  // ---- 6. 動画: ffmpeg で4コマ抜き出す ----
  {
    const pngPath = path.join(tmp, "plain.png");
    const mp4Path = path.join(tmp, "plain.mp4");
    fs.writeFileSync(pngPath, plain);
    execFileSync(ffmpegInstaller.path, [
      "-hide_banner", "-loglevel", "error", "-y",
      "-loop", "1", "-i", pngPath, "-t", "4", "-r", "10",
      "-vf", "scale=540:676", "-pix_fmt", "yuv420p", mp4Path,
    ]);
    const t0 = Date.now();
    const frames = await extractFrames(fs.readFileSync(mp4Path), 4);
    const extractMs = Date.now() - t0;
    check("動画: 4コマ抜き出した", frames.length === 4, `${extractMs}ms`);
    const { provider, calls } = countingProvider();
    const r = await runPipeline(frames, { provider, models: MODELS });
    log("動画(4コマ)", r);
    timings.push(`動画のコマ抜き出し(4コマ): ${extractMs}ms`);
    check("動画 → clear(fake)", r.result === "clear", `result=${r.result}`);
    check("動画: AI に渡すのは隠した4コマ", calls.length === 3 && calls.every((c) => c.images.length === 4));

    // 受け付ける形式(MP4・MOV・WebM)の分解器だけを使う。WebM は読め、AVI は読まない
    const webmPath = path.join(tmp, "plain.webm");
    const aviPath = path.join(tmp, "plain.avi");
    for (const [out, codec] of [
      [webmPath, "libvpx"],
      [aviPath, "mpeg4"],
    ] as const) {
      execFileSync(ffmpegInstaller.path, [
        "-hide_banner", "-loglevel", "error", "-y",
        "-loop", "1", "-i", pngPath, "-t", "3", "-r", "10",
        "-vf", "scale=270:338", "-c:v", codec, "-pix_fmt", "yuv420p", out,
      ]);
    }
    const webmFrames = await extractFrames(fs.readFileSync(webmPath), 3).catch(() => []);
    check("動画: WebM から4コマ抜き出せる", webmFrames.length === 4);
    const aviError = await extractFrames(fs.readFileSync(aviPath), 3).then(
      () => null,
      (err: unknown) => (err instanceof Error ? err.message : String(err))
    );
    check("動画: 許可していない形式(AVI)は読まない", aviError !== null, (aviError ?? "").slice(0, 80));
  }

  // ---- 7. 連絡先入りの動画: どのコマも塗ってから送る ----
  {
    const contact = await poster([
      "写真部 合同展",
      "問い合わせ: 090-1234-5678",
      "mail: photo.club@example.com",
      "代表 t188888",
    ]);
    const pngPath = path.join(tmp, "contact.png");
    const mp4Path = path.join(tmp, "contact.mp4");
    fs.writeFileSync(pngPath, contact);
    execFileSync(ffmpegInstaller.path, [
      "-hide_banner", "-loglevel", "error", "-y",
      "-loop", "1", "-i", pngPath, "-t", "4", "-r", "10",
      "-pix_fmt", "yuv420p", mp4Path,
    ]);
    const frames = await extractFrames(fs.readFileSync(mp4Path), 4);
    const { provider, calls } = countingProvider();
    const r = await runPipeline(frames, { provider, models: MODELS });
    log("連絡先入りの動画(4コマ)", r);
    const redact = find(r, "redact");
    const perFrame = (redact?.raw_json as { frames: { textKinds: Record<string, number> }[] }).frames;
    check(
      "連絡先入りの動画: どのコマも電話とメールを塗った",
      perFrame.length === 4 &&
        perFrame.every(
          (f) =>
            (f.textKinds.phone ?? 0) + (f.textKinds.digits ?? 0) > 0 &&
            (f.textKinds.email ?? 0) + (f.textKinds.emailish ?? 0) > 0
        ),
      perFrame.map((f) => Object.keys(f.textKinds).join("+")).join(" / ")
    );
    check(
      "連絡先入りの動画: 隠したうえで AI へ(1判定1回で4コマ)",
      redact?.verdict === REDACT_VERDICT.sent && calls.length === 3 && calls.every((c) => c.images.length === 4),
      redact?.reason ?? ""
    );
    check(
      "連絡先入りの動画: 記録に読み取った文字が残らない",
      !JSON.stringify(r.rows).match(/1234|5678|photo\.club|188888/)
    );
    if (calls[0]) fs.writeFileSync(path.join(tmp, "contact-video-frame-masked.jpg"), calls[0].images[0]);
  }

  // ---- 8. 最後のコマが取れない動画でも止めない(記録した尺が実際より長い) ----
  {
    const pngPath = path.join(tmp, "plain.png");
    const shortPath = path.join(tmp, "short.mp4");
    execFileSync(ffmpegInstaller.path, [
      "-hide_banner", "-loglevel", "error", "-y",
      "-loop", "1", "-i", pngPath, "-t", "3", "-r", "10",
      "-vf", "scale=270:338", "-pix_fmt", "yuv420p", shortPath,
    ]);
    const short = fs.readFileSync(shortPath);
    // 実際は3秒、記録は4秒 → 95% の位置(3.8秒)は取れず、手前の位置で取り直す
    const t0 = Date.now();
    const frames = await extractFrames(short, 4).catch((err: unknown) => {
      console.log(err);
      return [] as Buffer[];
    });
    check(
      "動画: 最後のコマが尺の外でも、手前で取り直して止めない",
      frames.length >= MIN_FRAMES,
      `${frames.length}コマ, ${Date.now() - t0}ms`
    );
    timings.push(`尺が短い動画のコマ抜き出し(取り直しあり): ${Date.now() - t0}ms`);
    // 実際は3秒、記録は40秒 → 取れるのは10%の位置の取り直し(2.4秒)の1コマだけ → error
    const tooFew = await extractFrames(short, 40).then(
      (f) => `取れた(${f.length}コマ)`,
      (err: unknown) => (err instanceof Error ? err.message : String(err))
    );
    check("動画: 2コマ未満しか取れない → error", tooFew.includes("取り出せませんでした"), tooFew.slice(0, 80));
  }

  console.log("\n--- 隠す処理の時間(コマごと、このPC) ---");
  for (const t of timings) console.log(t);
  console.log(`\n一時フォルダ: ${tmp}`);
  console.log(failures === 0 ? "\nすべて OK" : `\nNG が ${failures} 件`);
}

main()
  .catch((err) => {
    console.error(err);
    failures++;
  })
  .finally(async () => {
    await terminateRedactWorker();
    process.exit(failures === 0 ? 0 : 1);
  });
