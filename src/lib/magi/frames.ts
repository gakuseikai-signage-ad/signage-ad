import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { FRAME_POSITIONS } from "./config";

// 動画から数コマを PNG で抜き出す。Gemini には動画を丸ごと渡さず、このコマ(を隠したもの)だけを渡す

let ffmpegPathPromise: Promise<string> | undefined;

// ffmpeg の実行ファイルの場所。@ffmpeg-installer/linux-x64 は postinstall(chmod u+x)で実行権限を付けるが、
// インストール時のスクリプトが止められていると権限が無いまま同梱される。Vercel の /var/task は書き込めないので、
// 実行できなければ一時フォルダへ写して権限を付けたものを使う
function ffmpegPath(): Promise<string> {
  ffmpegPathPromise ??= (async () => {
    // 必要になったときに読む(このパッケージは実行ファイルが見つからないと読み込みで例外を出すため、
    // 先頭で読むと画像の確認まで止まる。ここで読めば、失敗は動画の申請の error として記録される)
    const { default: ffmpegInstaller } = await import("@ffmpeg-installer/ffmpeg");
    const original = ffmpegInstaller.path;
    if (process.platform === "win32") return original;
    try {
      await fs.promises.access(original, fs.constants.X_OK);
      return original;
    } catch {
      const copy = path.join(os.tmpdir(), "magi-ffmpeg");
      try {
        await fs.promises.access(copy, fs.constants.X_OK);
        return copy;
      } catch {
        await fs.promises.copyFile(original, copy);
        await fs.promises.chmod(copy, 0o755);
        return copy;
      }
    }
  })();
  ffmpegPathPromise.catch(() => {
    ffmpegPathPromise = undefined;
  });
  return ffmpegPathPromise;
}

// コマ抜き出し全体の上限時間(ミリ秒)。関数の maxDuration(180秒)を食いつぶさないため
export const EXTRACT_FRAMES_BUDGET_MS = 15_000;

// 1コマあたりの上限時間(ミリ秒)
const FRAME_TIMEOUT_MS = 10_000;

function runFfmpeg(bin: string, args: string[], timeoutMs: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    // 親プロセスの秘密情報(Supabase・Gemini・MAGI の鍵など)を子プロセスへ渡さない
    const child = spawn(bin, args, {
      stdio: ["ignore", "pipe", "pipe"],
      env: { PATH: process.env.PATH ?? "", NODE_ENV: process.env.NODE_ENV },
    });
    const chunks: Buffer[] = [];
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("ffmpeg が時間内に終わりませんでした"));
    }, timeoutMs);
    child.stdout.on("data", (c: Buffer) => chunks.push(c));
    child.stderr.on("data", (c: Buffer) => {
      // 失敗時の手がかりとして末尾だけ残す
      stderr = (stderr + c.toString()).slice(-2000);
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0 && chunks.length > 0) resolve(Buffer.concat(chunks));
      else reject(new Error(`ffmpeg が失敗しました(code ${code}): ${stderr.slice(-300)}`));
    });
  });
}

// video は動画のバイト列、durationSeconds は申請時に記録した尺(ffprobe は同梱されないため)
// overallDeadline は確認全体の締め切り(Date.now() の値)。コマ抜き出しの上限とどちらか早い方で打ち切る
export async function extractFrames(
  video: Buffer,
  durationSeconds: number,
  overallDeadline?: number
): Promise<Buffer[]> {
  const deadline = Math.min(Date.now() + EXTRACT_FRAMES_BUDGET_MS, overallDeadline ?? Infinity);
  const bin = await ffmpegPath();
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "magi-"));
  const input = path.join(dir, "input");
  try {
    await fs.promises.writeFile(input, video);
    const duration = Number.isFinite(durationSeconds) && durationSeconds > 0 ? durationSeconds : 1;
    const frames: Buffer[] = [];
    let lastError: unknown = null;
    let previousT = -1;
    frameLoop: for (const p of FRAME_POSITIONS) {
      // 最後のコマは尺の端だと取れないことがあるので、少し手前にする
      const planned = Math.max(0, Math.min(duration * p, duration - 0.1));
      // 取れなければ、前のコマより後ろの範囲で少し手前の位置を試す(記録した尺が実際より長い動画など)。
      // それでも取れなければこのコマは飛ばす
      const candidates = [planned, ...FRAME_FALLBACK_RATIOS.map((r) => planned * r)].filter(
        (t, i) => i === 0 || t > previousT + 0.05
      );
      for (const t of candidates) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          lastError = new Error("ffmpeg の全体の上限時間を超えました");
          break frameLoop;
        }
        try {
          frames.push(await extractOne(bin, input, t, Math.min(FRAME_TIMEOUT_MS, remaining)));
          previousT = t;
          break;
        } catch (err) {
          lastError = err;
        }
      }
    }
    // 1コマ取れないだけなら申請全体を止めない。ただし2コマ未満では動画の確認にならないので error にする
    if (frames.length < MIN_FRAMES) {
      const detail = lastError instanceof Error ? lastError.message : String(lastError ?? "");
      throw new Error(`動画のコマを${MIN_FRAMES}つ以上取り出せませんでした(${frames.length}コマ): ${detail}`);
    }
    return frames;
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

// 取れなかったコマの代わりに試す位置(予定の位置に対する割合)
const FRAME_FALLBACK_RATIOS = [0.85, 0.6];

// 動画の確認に要る最低のコマ数
export const MIN_FRAMES = 2;

// t 秒の位置の1コマを PNG で取り出す
function extractOne(bin: string, input: string, t: number, timeoutMs: number): Promise<Buffer> {
  // -protocol_whitelist でローカルファイルとパイプ以外は開かせない(細工された動画からの外部通信を防ぐ)
  // -ss を -i の前に置くと、その位置まで速く飛べる
  return runFfmpeg(
    bin,
    [
      "-hide_banner",
      "-loglevel",
      "error",
      "-protocol_whitelist",
      "file,pipe",
      // 読む形式も、申請で受け付ける動画(MP4・MOV・WebM)の分解器に限る。
      // ffmpeg 4.1 の分解器の名前は "mov,mp4,m4a,3gp,3g2,mj2" と "matroska,webm"
      "-format_whitelist",
      "mov,mp4,m4a,3gp,3g2,mj2,matroska,webm",
      "-ss",
      t.toFixed(2),
      "-i",
      input,
      "-frames:v",
      "1",
      "-f",
      "image2pipe",
      "-vcodec",
      "png",
      "pipe:1",
    ],
    timeoutMs
  );
}
