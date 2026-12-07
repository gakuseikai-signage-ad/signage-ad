"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Application } from "@/lib/types";
import { REJECTION_REASONS } from "@/lib/rejectionReasons";
import {
  CONTACT_RESULT_LABEL,
  CONTACT_SUBJECT,
  ContactInfo,
  buildContactMessage,
  parseContactInfo,
} from "@/lib/contactNotice";

// 承認・却下のあと、申請者へ手で連絡するための知らせ。contact が読めなかったときは宛先だけ出す
type ContactNotice = {
  key: string;
  action: "承認" | "却下";
  applicantName: string;
  applicantEmail: string;
  contact: ContactInfo | null;
};

export default function ApplicationList({
  applications,
}: {
  applications: (Application & { videoUrl: string })[];
}) {
  const router = useRouter();
  const [pendingActionId, setPendingActionId] = useState<string | null>(null);
  const [reasonByApplication, setReasonByApplication] = useState<Record<string, string>>({});
  const [errorByApplication, setErrorByApplication] = useState<Record<string, string>>({});
  // 処理後は router.refresh() で申請が一覧から消えるため、連絡が必要な知らせは一覧の外に出す
  const [notices, setNotices] = useState<ContactNotice[]>([]);
  const [copyStateByKey, setCopyStateByKey] = useState<Record<string, "copied" | "failed">>({});

  function addContactNotice(app: Application, action: "承認" | "却下", body: { contact?: unknown }) {
    const contact = parseContactInfo(body.contact);
    setNotices((prev) => [
      ...prev,
      {
        key: `${app.id}-${Date.now()}`,
        action,
        applicantName: contact?.applicantName ?? app.applicant_name,
        applicantEmail: contact?.applicantEmail ?? app.applicant_email,
        contact,
      },
    ]);
  }

  async function copyMessage(key: string, text: string) {
    try {
      await navigator.clipboard.writeText(text);
      setCopyStateByKey((prev) => ({ ...prev, [key]: "copied" }));
    } catch {
      // 非HTTPSや権限拒否で使えないときは、下の文面を手で選択してコピーしてもらう
      setCopyStateByKey((prev) => ({ ...prev, [key]: "failed" }));
    }
  }

  async function handleApprove(app: Application) {
    const id = app.id;
    setPendingActionId(id);
    const res = await fetch(`/api/admin/applications/${id}/approve`, { method: "POST" });
    setPendingActionId(null);
    if (res.ok) {
      addContactNotice(app, "承認", await res.json().catch(() => ({})));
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
      addContactNotice(app, "却下", await res.json().catch(() => ({})));
      router.refresh();
    } else {
      const body = await res.json().catch(() => ({}));
      setErrorByApplication((prev) => ({ ...prev, [id]: body.error ?? "却下に失敗しました。" }));
    }
  }

  const noticeList =
    notices.length > 0 ? (
      <div className="mt-2 rounded border border-yellow-400 bg-yellow-50 p-3 text-sm text-yellow-900">
        <p className="font-medium">申請者への連絡が必要です</p>
        <p className="mt-1 text-xs">
          結果は自動では届きません。下の宛先へ、文面案をもとに学生会のメールから連絡してください。
        </p>
        <ul className="mt-2 flex flex-col gap-3">
          {notices.map((n) => {
            const message = n.contact ? buildContactMessage(n.contact) : null;
            const copyState = copyStateByKey[n.key];
            return (
              <li key={n.key} className="rounded border border-yellow-300 bg-white p-3">
                <p>
                  {n.applicantName} 様 ・{" "}
                  {n.contact ? CONTACT_RESULT_LABEL[n.contact.result] : n.action}
                </p>
                <p className="mt-1">
                  宛先: <span className="select-all font-mono">{n.applicantEmail}</span>
                </p>
                {n.contact && message ? (
                  <>
                    <p className="mt-1">
                      件名例: <span className="select-all">{CONTACT_SUBJECT[n.contact.result]}</span>
                    </p>
                    <textarea
                      readOnly
                      value={message}
                      rows={message.split("\n").length}
                      onFocus={(e) => e.currentTarget.select()}
                      className="mt-2 w-full resize-y rounded border border-gray-300 p-2 text-xs text-gray-900"
                    />
                    <div className="mt-1 flex items-center gap-2">
                      <button
                        className="rounded bg-yellow-700 px-2 py-1 text-xs text-white"
                        onClick={() => copyMessage(n.key, message)}
                      >
                        文面をコピー
                      </button>
                      {copyState === "copied" && <span className="text-xs">コピーしました</span>}
                      {copyState === "failed" && (
                        <span className="text-xs">
                          コピーできませんでした。上の文面を選択してコピーしてください
                        </span>
                      )}
                    </div>
                  </>
                ) : (
                  <p className="mt-1 text-xs">
                    文面案を作れませんでした。{n.action}したことを申請者へ直接連絡してください。
                  </p>
                )}
              </li>
            );
          })}
        </ul>
        <button
          className="mt-2 text-xs underline"
          onClick={() => {
            setNotices([]);
            setCopyStateByKey({});
          }}
        >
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
