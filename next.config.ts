import type { NextConfig } from "next";

// MAGI の確認の関数(/api/magi/review)だけが使う重い部品。
// まとめて束ねず、node_modules から読み込む(ネイティブのバイナリや作業用スレッドのファイルを使うため)
const MAGI_REVIEW_ROUTE = "/api/magi/review";

const nextConfig: NextConfig = {
  serverExternalPackages: ["onnxruntime-node", "tesseract.js", "sharp", "@ffmpeg-installer/ffmpeg", "jsqr"],
  outputFileTracingIncludes: {
    [MAGI_REVIEW_ROUTE]: [
      // 顔検出のモデルと OCR の言語データ(同梱したものを読む)
      "./magi-assets/**/*",
      // tesseract.js の作業用スレッドと本体(パスを組み立てて読むため、自動では拾われないことがある)
      "./node_modules/tesseract.js/src/**/*",
      "./node_modules/tesseract.js-core/*.js",
      "./node_modules/tesseract.js-core/*.wasm",
      // 作業用スレッドが読む部品(作業用スレッドの側の require は自動では追われない)
      "./node_modules/wasm-feature-detect/**/*",
      "./node_modules/bmp-js/**/*",
      "./node_modules/zlibjs/**/*",
      "./node_modules/idb-keyval/**/*",
      // onnxruntime-node のネイティブ部品(パスを組み立てて読むため自動では拾われない)。Vercel は Linux x64
      "./node_modules/onnxruntime-node/bin/napi-v6/linux/x64/**/*",
      // sharp の Linux x64 用の部品(Vercel でのビルド時に入る)
      "./node_modules/@img/sharp-linux-x64/**/*",
      "./node_modules/@img/sharp-libvips-linux-x64/**/*",
      // ffmpeg の実行ファイル(Vercel は Linux x64)
      "./node_modules/@ffmpeg-installer/ffmpeg/**/*",
      "./node_modules/@ffmpeg-installer/linux-x64/**/*",
    ],
  },
  outputFileTracingExcludes: {
    [MAGI_REVIEW_ROUTE]: [
      // 他の OS 向けのバイナリは要らない(関数の容量上限 250MB に収めるため)
      "./node_modules/onnxruntime-node/bin/napi-v6/darwin/**/*",
      "./node_modules/onnxruntime-node/bin/napi-v6/win32/**/*",
      "./node_modules/onnxruntime-node/bin/napi-v6/linux/arm64/**/*",
      "./node_modules/@ffmpeg-installer/win32-*/**/*",
      "./node_modules/@ffmpeg-installer/darwin-*/**/*",
      // 中身を JS に埋め込んだ版の wasm は使わない(.wasm を直接読む)
      "./node_modules/tesseract.js-core/*.wasm.js",
    ],
  },
};

export default nextConfig;
