"use client";

import { useEffect, useRef, useState } from "react";
import {
  IMAGE_DISPLAY_SECONDS,
  formatMegabytes,
  isAllowedImageType,
  isAllowedVideoType,
} from "@/lib/media";

type SubmitState = "idle" | "submitting" | "done" | "error";

const UNSUPPORTED_TYPE_MESSAGE =
  "対応していないファイル形式です。動画は MP4・WebM・MOV、画像は JPEG・PNG・WebP を選んでください(iPhone の HEIC 画像は JPEG に変換してください)。";

async function readError(res: Response, fallback: string): Promise<string> {
  const body = await res.json().catch(() => ({}));
  return typeof body.error === "string" ? body.error : fallback;
}

// ドラッグ中のものがファイルかどうか(テキスト選択やリンクのドラッグには反応しない)
function isFileDrag(e: DragEvent): boolean {
  return Array.from(e.dataTransfer?.types ?? []).includes("Files");
}

export default function ApplyForm({
  maxVideoDurationSeconds,
  maxUploadBytes,
  aiReview,
}: {
  maxVideoDurationSeconds: number;
  maxUploadBytes: number;
  aiReview: boolean;
}) {
  const MAX_VIDEO_DURATION_SECONDS = maxVideoDurationSeconds;
  const sizeLimitMessage = `ファイルサイズが上限(${formatMegabytes(maxUploadBytes)})を超えています。動画を短くするか、解像度を下げてから申請してください。`;

  const [applicantName, setApplicantName] = useState("");
  const [applicantType, setApplicantType] = useState<"group" | "individual">("group");
  const [applicantEmail, setApplicantEmail] = useState("");
  const [requestedDisplayDays, setRequestedDisplayDays] = useState(14);
  const [file, setFile] = useState<File | null>(null);
  const [isImage, setIsImage] = useState(false);
  const [videoDuration, setVideoDuration] = useState<number | null>(null);
  const [durationError, setDurationError] = useState<string | null>(null);
  const [submitState, setSubmitState] = useState<SubmitState>("idle");
  const [progressLabel, setProgressLabel] = useState("送信中...");
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [aiConsent, setAiConsent] = useState(false);
  const [isDragging, setIsDragging] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  function handleFileChange(e: React.ChangeEvent<HTMLInputElement>) {
    selectFile(e.target.files?.[0] ?? null);
  }

  function selectFile(selected: File | null) {
    setFile(null);
    setIsImage(false);
    setVideoDuration(null);
    setDurationError(null);

    if (!selected) return;

    if (!isAllowedImageType(selected.type) && !isAllowedVideoType(selected.type)) {
      setDurationError(UNSUPPORTED_TYPE_MESSAGE);
      return;
    }
    if (selected.size <= 0) {
      setDurationError("ファイルが空です。別のファイルを選んでください。");
      return;
    }
    if (selected.size > maxUploadBytes) {
      setDurationError(sizeLimitMessage);
      return;
    }

    if (isAllowedImageType(selected.type)) {
      setIsImage(true);
      setVideoDuration(IMAGE_DISPLAY_SECONDS);
      setFile(selected);
      return;
    }

    const url = URL.createObjectURL(selected);
    const video = document.createElement("video");
    video.preload = "metadata";
    video.src = url;
    video.onloadedmetadata = () => {
      const duration = video.duration;
      URL.revokeObjectURL(url);
      if (!Number.isFinite(duration) || duration <= 0) {
        setDurationError("動画の尺を読み取れませんでした。別のファイルを試してください。");
        return;
      }
      setVideoDuration(duration);
      if (duration > MAX_VIDEO_DURATION_SECONDS) {
        setDurationError(
          `動画の尺が${duration.toFixed(1)}秒です。${MAX_VIDEO_DURATION_SECONDS}秒以内の動画を選んでください。`
        );
        setFile(null);
      } else {
        setFile(selected);
      }
    };
    video.onerror = () => {
      URL.revokeObjectURL(url);
      setDurationError("ファイルを読み込めませんでした。別のファイルを試してください。");
    };
  }

  // ページ全体へのドロップをファイル選択として受け付ける。枠の外に落としたときに
  // ブラウザがファイルを開いて(ページ遷移して)入力が消えるのを防ぐ。
  // リスナーは一度だけ登録するため、最新の選択処理と送信状態は ref 経由で参照する。
  const selectFileRef = useRef(selectFile);
  const dropDisabledRef = useRef(false);
  useEffect(() => {
    selectFileRef.current = selectFile;
    dropDisabledRef.current = submitState === "submitting" || submitState === "done";
  });

  useEffect(() => {
    // 子要素への出入りでも dragenter/dragleave が発生するため、回数で数えてちらつきを防ぐ
    let dragDepth = 0;

    function onDragEnter(e: DragEvent) {
      if (!isFileDrag(e)) return;
      e.preventDefault();
      dragDepth += 1;
      if (!dropDisabledRef.current) setIsDragging(true);
    }
    function onDragOver(e: DragEvent) {
      if (!isFileDrag(e)) return;
      // preventDefault しないとドロップ時にブラウザがファイルを開く
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = dropDisabledRef.current ? "none" : "copy";
    }
    function onDragLeave(e: DragEvent) {
      if (!isFileDrag(e)) return;
      dragDepth = Math.max(0, dragDepth - 1);
      if (dragDepth === 0) setIsDragging(false);
    }
    function onDrop(e: DragEvent) {
      if (!isFileDrag(e)) return;
      e.preventDefault();
      dragDepth = 0;
      setIsDragging(false);
      // 送信中・送信後はドロップを無視する(ブラウザに開かせないため preventDefault はする)
      if (dropDisabledRef.current) return;
      const dropped = e.dataTransfer?.files?.[0];
      if (!dropped) return;
      // input[type=file] の表示と required の判定を合わせるため、ドロップしたファイルを input にも入れる
      const input = fileInputRef.current;
      if (input) {
        try {
          const dt = new DataTransfer();
          dt.items.add(dropped);
          input.files = dt.files;
        } catch {
          // DataTransfer を作れない古いブラウザでは input の表示だけ更新しない
        }
      }
      selectFileRef.current(dropped);
    }
    function onDragEnd() {
      dragDepth = 0;
      setIsDragging(false);
    }

    window.addEventListener("dragenter", onDragEnter);
    window.addEventListener("dragover", onDragOver);
    window.addEventListener("dragleave", onDragLeave);
    window.addEventListener("drop", onDrop);
    window.addEventListener("dragend", onDragEnd);
    return () => {
      window.removeEventListener("dragenter", onDragEnter);
      window.removeEventListener("dragover", onDragOver);
      window.removeEventListener("dragleave", onDragLeave);
      window.removeEventListener("drop", onDrop);
      window.removeEventListener("dragend", onDragEnd);
    };
  }, []);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!file) return;
    if (aiReview && !aiConsent) return;

    setSubmitState("submitting");
    setErrorMessage(null);

    const fields = {
      applicant_name: applicantName,
      applicant_type: applicantType,
      applicant_email: applicantEmail,
      requested_display_days: requestedDisplayDays,
      video_duration_seconds: videoDuration ?? 0,
      file_type: file.type,
      file_size: file.size,
      ...(aiReview ? { ai_consent: true } : {}),
    };

    try {
      // ① 入力の検証と、アップロード用の署名付きURLの発行
      setProgressLabel("確認中...");
      const prepareRes = await fetch("/api/applications", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(fields),
      });
      if (!prepareRes.ok) {
        throw new Error(await readError(prepareRes, "申請の送信に失敗しました。"));
      }
      const { uploadUrl, uploadPath } = await prepareRes.json();

      // ② Supabase Storage へ直接アップロード(署名付きURLのトークンで認可されるため、キーは不要)
      setProgressLabel("アップロード中...(大きいファイルは時間がかかります)");
      const uploadBody = new FormData();
      uploadBody.append("cacheControl", "3600");
      uploadBody.append("", file);
      const uploadRes = await fetch(uploadUrl, {
        method: "PUT",
        headers: { "x-upsert": "false" },
        body: uploadBody,
      });
      if (!uploadRes.ok) {
        throw new Error(
          uploadRes.status === 413
            ? sizeLimitMessage
            : "ファイルのアップロードに失敗しました。通信環境を確認して、もう一度お試しください。"
        );
      }

      // ③ サーバーでファイルの中身を確認して申請を確定
      setProgressLabel("ファイルを確認中...");
      const confirmOnce = () =>
        fetch("/api/applications/confirm", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ ...fields, upload_path: uploadPath }),
        });
      // 一時的な失敗(5xx・通信断)ならアップロード済みファイルはサーバーに残るので、1回だけ確定をやり直す
      let confirmRes = await confirmOnce().catch(() => null);
      if (!confirmRes || confirmRes.status >= 500) {
        await new Promise((resolve) => setTimeout(resolve, 2000));
        confirmRes = await confirmOnce().catch(() => null);
      }
      if (!confirmRes) {
        throw new Error(
          "通信が切れたため、申請が届いたか確認できませんでした。数分おいてから、もう一度お試しいただくか、届いているか学生会にお問い合わせください。"
        );
      }
      if (!confirmRes.ok) {
        throw new Error(await readError(confirmRes, "申請の登録に失敗しました。"));
      }

      setSubmitState("done");
    } catch (err) {
      setSubmitState("error");
      setErrorMessage(
        err instanceof Error && err.message
          ? err.message
          : "予期しないエラーが発生しました。"
      );
    }
  }

  if (submitState === "done") {
    return (
      <main className="mx-auto max-w-lg p-8">
        <h1 className="text-xl font-bold">申請を受け付けました</h1>
        <p className="mt-4 text-sm text-gray-600">
          学生会が内容を確認します。審査の結果は、入力いただいたメールアドレスへメールで自動的にお送りします(送信元は学生会の Gmail です)。届かない場合は、迷惑メールフォルダもご確認ください。
        </p>
      </main>
    );
  }

  return (
    <main className="mx-auto max-w-lg p-8">
      <h1 className="text-xl font-bold">学内サイネージ掲示 申請フォーム</h1>
      <p className="mt-2 text-sm text-gray-600">
        動画は{MAX_VIDEO_DURATION_SECONDS}秒以内、画像は{IMAGE_DISPLAY_SECONDS}
        秒間表示されます。ファイルサイズは{formatMegabytes(maxUploadBytes)}まで(動画は MP4・WebM・MOV、画像は JPEG・PNG・WebP)。学生会が内容を確認したうえで掲示します。
      </p>
      <p className="mt-2 text-sm text-gray-600">
        誹謗中傷・政治宗教の勧誘・外部企業の商業広告は掲載できません。学生自身の小規模な創作物販売(同人誌即売会・ハンドメイド作品等)の告知は可能です。
      </p>
      <p className="mt-2 text-sm text-gray-600">
        ファンアートは、自分で描いた非営利の作品に限ります。公式画像の転載・トレースはできません。公式が二次創作を禁止している作品は掲示できません。
      </p>
      <p className="mt-2 text-sm text-gray-600">
        学生会がサイネージを使用する必要がある場合、事前のご連絡なく一時的に表示が切り替わることがあります。あらかじめご了承ください。
      </p>

      <form onSubmit={handleSubmit} className="mt-6 flex flex-col gap-4">
        <label className="flex flex-col gap-1">
          <span className="text-sm font-medium">申請種別</span>
          <select
            className="rounded border border-gray-300 bg-white px-3 py-2 text-gray-900"
            value={applicantType}
            onChange={(e) => setApplicantType(e.target.value as "group" | "individual")}
          >
            <option value="group">サークル・部活動</option>
            <option value="individual">個人・有志プロジェクト</option>
          </select>
        </label>

        <label className="flex flex-col gap-1">
          <span className="text-sm font-medium">団体名 / お名前</span>
          <input
            required
            className="rounded border border-gray-300 bg-white px-3 py-2 text-gray-900"
            value={applicantName}
            onChange={(e) => setApplicantName(e.target.value)}
          />
        </label>

        <label className="flex flex-col gap-1">
          <span className="text-sm font-medium">連絡先メールアドレス</span>
          <input
            required
            type="email"
            className="rounded border border-gray-300 bg-white px-3 py-2 text-gray-900"
            value={applicantEmail}
            onChange={(e) => setApplicantEmail(e.target.value)}
          />
        </label>

        <label className="flex flex-col gap-1">
          <span className="text-sm font-medium">掲載希望期間</span>
          <select
            className="rounded border border-gray-300 bg-white px-3 py-2 text-gray-900"
            value={requestedDisplayDays}
            onChange={(e) => setRequestedDisplayDays(Number(e.target.value))}
          >
            <option value={7}>1週間</option>
            <option value={14}>2週間</option>
            <option value={30}>1ヶ月</option>
            <option value={60}>2ヶ月</option>
            <option value={90}>3ヶ月</option>
          </select>
          <span className="text-xs text-gray-500">
            表示開始日から起算した希望期間です。期間経過後は自動的に掲示を終了します。
          </span>
        </label>

        <label className="flex flex-col gap-1">
          <span className="text-sm font-medium">掲示する動画・画像</span>
          <input
            required
            ref={fileInputRef}
            type="file"
            accept="video/mp4,video/webm,video/quicktime,image/jpeg,image/png,image/webp"
            onChange={handleFileChange}
          />
        </label>

        {videoDuration !== null && !durationError && (
          <p className="text-sm text-green-700">
            {isImage
              ? `画像を選択しました(${IMAGE_DISPLAY_SECONDS}秒間表示されます)`
              : `動画の尺: ${videoDuration.toFixed(1)}秒 (OK)`}
          </p>
        )}
        {durationError && <p className="text-sm text-red-600">{durationError}</p>}

        {aiReview && (
          <section className="rounded border border-gray-300 bg-gray-50 p-4 text-sm text-gray-700">
            <h2 className="font-medium text-gray-900">AIによる一次確認について</h2>
            <p className="mt-2">
              担当者の負担を減らすため、掲示物の内容をAI(Google の Gemini)が先に確認します。
            </p>
            <ul className="mt-2 list-disc space-y-1 pl-5">
              <li>
                AIが確認するのは、掲示物の画像(動画の場合は数コマの画像)だけです。お名前とメールアドレスはAIに送りません。
              </li>
              <li>
                AIに送る前に、写っている顔をぼかし、電話番号・メールアドレス・学籍番号・住所などを黒く塗りつぶします。うまく隠せないと判断した画像はAIに送らず、担当者だけが確認します。ただし、すべてを隠せるとは限りません。
              </li>
              <li>
                このAIは無料で利用できるサービスのため、送った画像は Google がサービスの改善に使うことがあり、Google の担当者が見ることもあります。
              </li>
              <li>AIが掲示を断ることはありません。掲示するかどうかは、担当者が判断します。</li>
            </ul>
            <label className="mt-3 flex items-start gap-2 font-medium text-gray-900">
              <input
                type="checkbox"
                required
                checked={aiConsent}
                onChange={(e) => setAiConsent(e.target.checked)}
                className="mt-1"
              />
              <span>上の内容を確認し、同意します(必須)</span>
            </label>
          </section>
        )}

        {errorMessage && <p className="text-sm text-red-600">{errorMessage}</p>}

        <button
          type="submit"
          disabled={!file || (aiReview && !aiConsent) || submitState === "submitting"}
          className="rounded bg-black px-4 py-2 text-white disabled:opacity-40"
        >
          {submitState === "submitting" ? progressLabel : "申請する"}
        </button>
      </form>

      {isDragging && submitState !== "submitting" && (
        <div
          aria-hidden="true"
          className="pointer-events-none fixed inset-0 z-50 flex items-center justify-center bg-black/50"
        >
          <p className="rounded-lg border-2 border-dashed border-white px-8 py-6 text-lg font-bold text-white">
            ここにドロップしてファイルを選択
          </p>
        </div>
      )}
    </main>
  );
}
