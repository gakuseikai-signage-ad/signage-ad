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

const FRAME_TIMEOUT_MS = 15_000;

function runFfmpeg(bin: string, args: string[]): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { stdio: ["ignore", "pipe", "pipe"] });
    const chunks: Buffer[] = [];
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("ffmpeg が時間内に終わりませんでした"));
    }, FRAME_TIMEOUT_MS);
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
export async function extractFrames(video: Buffer, durationSeconds: number): Promise<Buffer[]> {
  const bin = await ffmpegPath();
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "magi-"));
  const input = path.join(dir, "input");
  try {
    await fs.promises.writeFile(input, video);
    const duration = Number.isFinite(durationSeconds) && durationSeconds > 0 ? durationSeconds : 1;
    const frames: Buffer[] = [];
    for (const p of FRAME_POSITIONS) {
      // 最後のコマは尺の端だと取れないことがあるので、少し手前にする
      const t = Math.max(0, Math.min(duration * p, duration - 0.1));
      // -ss を -i の前に置くと、その位置まで速く飛べる
      const png = await runFfmpeg(bin, [
        "-hide_banner",
        "-loglevel",
        "error",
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
      ]);
      frames.push(png);
    }
    return frames;
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}
