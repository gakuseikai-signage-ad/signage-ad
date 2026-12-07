"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Application } from "@/lib/types";
import { REJECTION_REASONS } from "@/lib/rejectionReasons";

export default function ApplicationList({
  applications,
}: {
  applications: (Application & { videoUrl: string })[];
}) {
  const router = useRouter();
  const [pendingActionId, setPendingActionId] = useState<string | null>(null);
  const [reasonByApplication, setReasonByApplication] = useState<Record<string, string>>({});
  const [errorByApplication, setErrorByApplication] = useState<Record<string, string>>({});
  // 処理後は router.refresh() で申請が一覧から消えるため、メール未送信の知らせは一覧の外に出す
  const [notices, setNotices] = useState<string[]>([]);

  function addMailNotice(app: Application, action: "承認" | "却下", body: { mailSent?: unknown }) {
    if (body.mailSent === false) {
      setNotices((prev) => [
        ...prev,
        `「${app.applicant_name}」を${action}しましたが、メール未送信です。${app.applicant_email} へ直接連絡してください。`,
      ]);
    }
  }

  async function handleApprove(app: Application) {
    const id = app.id;
    setPendingActionId(id);
    const res = await fetch(`/api/admin/applications/${id}/approve`, { method: "POST" });
    setPendingActionId(null);
    if (res.ok) {
      addMailNotice(app, "承認", await res.json().catch(() => ({})));
      router.refresh();
    } else {
      const body = await res.json().catch(() => ({}));
      setErrorByApplication((prev) => ({ ...prev, [id]: body.error ?? "承認に失敗しました。" }));
    }
  }

  async function handleReject(app: Application) {
    const id = app.id;
    const reason = reasonByApplication[id];
    if (!reason) {
      setErrorByApplication((prev) => ({ ...prev, [id]: "却下理由を選択してください。" }));
      return;
    }
    setPendingActionId(id);
    const res = await fetch(`/api/admin/applications/${id}/reject`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ reason }),
    });
    setPendingActionId(null);
    if (res.ok) {
      addMailNotice(app, "却下", await res.json().catch(() => ({})));
      router.refresh();
    } else {
      const body = await res.json().catch(() => ({}));
      setErrorByApplication((prev) => ({ ...prev, [id]: body.error ?? "却下に失敗しました。" }));
    }
  }

  const noticeList =
    notices.length > 0 ? (
      <div className="mt-2 rounded border border-yellow-400 bg-yellow-50 p-3 text-sm text-yellow-900">
        <ul className="list-disc pl-5">
          {notices.map((n, i) => (
            <li key={i}>{n}</li>
          ))}
        </ul>
        <button className="mt-2 text-xs underline" onClick={() => setNotices([])}>
          閉じる
        </button>
      </div>
    ) : null;

  if (applications.length === 0) {
    return (
      <>
        {noticeList}
        <p className="mt-2 text-sm text-gray-500">未対応の申請はありません。</p>
      </>
    );
  }

  return (
    <>
    {noticeList}
    <ul className="mt-4 flex flex-col gap-6">
      {applications.map((app) => (
        <li key={app.id} className="rounded border p-4">
          <div className="flex flex-col gap-2 sm:flex-row sm:gap-4">
            {app.media_type === "image" ? (
              <img
                src={app.videoUrl}
                alt={`${app.applicant_name}の申請画像`}
                className="w-full max-w-xs rounded bg-black object-contain"
              />
            ) : (
              <video src={app.videoUrl} controls className="w-full max-w-xs rounded bg-black" />
            )}
            <div className="flex-1 text-sm">
              <p className="font-medium">
                {app.applicant_name}({app.applicant_type === "group" ? "サークル・部活動" : "個人"})
              </p>
              <p className="text-gray-500">{app.applicant_email}</p>
              <p className="text-gray-500">
                {app.media_type === "image"
                  ? `画像(${app.video_duration_seconds.toFixed(0)}秒間表示)`
                  : `動画・尺: ${app.video_duration_seconds.toFixed(1)}秒`}
              </p>
            </div>
          </div>

          <div className="mt-3 flex flex-wrap items-center gap-2">
            <button
              onClick={() => handleApprove(app)}
              disabled={pendingActionId === app.id}
              className="rounded bg-green-700 px-3 py-1.5 text-sm text-white disabled:opacity-40"
            >
              承認
            </button>

            <select
              className="rounded border px-2 py-1.5 text-sm"
              value={reasonByApplication[app.id] ?? ""}
              onChange={(e) =>
                setReasonByApplication((prev) => ({ ...prev, [app.id]: e.target.value }))
              }
            >
              <option value="">却下理由を選択...</option>
              {REJECTION_REASONS.map((r) => (
                <option key={r.value} value={r.value}>
                  {r.label}
                </option>
              ))}
            </select>

            <button
              onClick={() => handleReject(app)}
              disabled={pendingActionId === app.id}
              className="rounded bg-red-700 px-3 py-1.5 text-sm text-white disabled:opacity-40"
            >
              却下
            </button>
          </div>

          {errorByApplication[app.id] && (
            <p className="mt-2 text-sm text-red-600">{errorByApplication[app.id]}</p>
          )}
        </li>
      ))}
    </ul>
    </>
  );
}
