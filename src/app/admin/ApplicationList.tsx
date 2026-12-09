"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Application } from "@/lib/types";
import { MAX_REJECTION_REASON_LENGTH } from "@/lib/rejectionReasons";
import {
  CONTACT_RESULT_LABEL,
  CONTACT_SUBJECT,
  ContactInfo,
  buildContactMessage,
  parseContactInfo,
} from "@/lib/contactNotice";
import type { MagiCard } from "@/lib/magi/show";
import MagiRerunButton from "./MagiRerunButton";

// 自動メールの結果(API の mail)。読めなかったときは null(送れたか分からないので手動連絡を促す)
// uncertain: 送信が途中で切れた(届いている可能性がある)
type MailResult = {
  status: "sent" | "failed" | "skipped" | "held";
  error?: string;
  uncertain?: boolean;
};

function parseMailResult(value: unknown): MailResult | null {
  if (!value || typeof value !== "object") return null;
  const v = value as Record<string, unknown>;
  if (v.status !== "sent" && v.status !== "failed" && v.status !== "skipped" && v.status !== "held") {
    return null;
  }
  return {
    status: v.status,
    error: typeof v.error === "string" ? v.error : undefined,
    uncertain: v.uncertain === true,
  };
}

// 名前に URL やドメインのような文字列が入っている申請(結果メールに名前が載るため、なりすまし送信に使われ得る)。
// 全角の「ｗｗｗ．」なども拾うよう NFKC で正規化してから見る。「J.Smith」のような名前も当たるが、目視の注意喚起なので許容する
const URL_LIKE_PATTERN = /https?:|www\.|[a-z0-9-]+\.[a-z]{2,}/i;

function hasUrlLikeName(name: string): boolean {
  return URL_LIKE_PATTERN.test(name.normalize("NFKC"));
}

const UNKNOWN_RESULT_MESSAGE = "結果が分かりません。画面を更新して状態を確認してください";

// API を呼び、JSON の本文を返す。通信の失敗・5xx・JSON でない応答は unknown(処理されたか分からない)とする
async function postAdminAction(
  url: string,
  init: RequestInit
): Promise<{ kind: "unknown" } | { kind: "done"; ok: boolean; body: Record<string, unknown> }> {
  let res: Response;
  try {
    res = await fetch(url, { method: "POST", ...init });
  } catch {
    return { kind: "unknown" };
  }
  if (res.status >= 500) return { kind: "unknown" };
  const body: unknown = await res.json().catch(() => null);
  if (!body || typeof body !== "object") return { kind: "unknown" };
  return { kind: "done", ok: res.ok, body: body as Record<string, unknown> };
}

// 承認・却下のあとの知らせ。メールを送れなかったときは、手で連絡するための宛先と文面を出す。
// contact が読めなかったときは宛先だけ出す
type ContactNotice = {
  key: string;
  action: "承認" | "却下";
  applicantName: string;
  applicantEmail: string;
  contact: ContactInfo | null;
  mail: MailResult | null;
  // 応答を読めず、処理されたかどうか分からない
  unknown?: boolean;
};

// MAGI の結果の見た目(「判定を表示」のときだけ使う)
const MAGI_BADGE_CLASS: Record<MagiCard["status"], string> = {
  clear: "border-green-400 bg-green-50 text-green-900",
  needs_review: "border-yellow-400 bg-yellow-50 text-yellow-900",
  error: "border-red-300 bg-red-50 text-red-900",
  interrupted: "border-gray-400 bg-gray-100 text-gray-800",
  running: "border-blue-300 bg-blue-50 text-blue-900",
  unchecked: "border-gray-300 bg-white text-gray-600",
};

// magi は「判定を表示」(show)のときだけ渡る。記録だけ・停止のときは渡らず、何も出さない
export default function ApplicationList({
  applications,
  magi,
}: {
  applications: (Application & { videoUrl: string })[];
  magi?: Record<string, MagiCard>;
}) {
  const router = useRouter();
  const [pendingActionId, setPendingActionId] = useState<string | null>(null);
  const [reasonByApplication, setReasonByApplication] = useState<Record<string, string>>({});
  const [errorByApplication, setErrorByApplication] = useState<Record<string, string>>({});
  // 処理後は router.refresh() で申請が一覧から消えるため、連絡の結果の知らせは一覧の外に出す
  const [notices, setNotices] = useState<ContactNotice[]>([]);
  const [copyStateByKey, setCopyStateByKey] = useState<Record<string, "copied" | "failed">>({});

  function addContactNotice(
    app: Application,
    action: "承認" | "却下",
    body: { contact?: unknown; mail?: unknown }
  ) {
    const contact = parseContactInfo(body.contact);
    const mail = parseMailResult(body.mail);
    setNotices((prev) => [
      ...prev,
      {
        key: `${app.id}-${Date.now()}`,
        action,
        applicantName: contact?.applicantName ?? app.applicant_name,
        applicantEmail: contact?.applicantEmail ?? app.applicant_email,
        contact,
        mail,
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

  // 処理されたか分からないときは、一覧の外に知らせを出してから画面を更新する(行が消えても読めるように)
  function addUnknownNotice(app: Application, action: "承認" | "却下") {
    setNotices((prev) => [
      ...prev,
      {
        key: `${app.id}-${Date.now()}`,
        action,
        applicantName: app.applicant_name,
        applicantEmail: app.applicant_email,
        contact: null,
        mail: null,
        unknown: true,
      },
    ]);
    router.refresh();
  }

  async function runAction(app: Application, action: "承認" | "却下", url: string, init: RequestInit) {
    const id = app.id;
    setPendingActionId(id);
    setErrorByApplication((prev) => ({ ...prev, [id]: "" }));
    try {
      const result = await postAdminAction(url, init);
      if (result.kind === "unknown") {
        addUnknownNotice(app, action);
      } else if (result.ok) {
        addContactNotice(app, action, result.body);
        router.refresh();
      } else {
        const message = typeof result.body.error === "string" ? result.body.error : `${action}に失敗しました。`;
        setErrorByApplication((prev) => ({ ...prev, [id]: message }));
      }
    } finally {
      setPendingActionId(null);
    }
  }

  async function handleApprove(app: Application) {
    await runAction(app, "承認", `/api/admin/applications/${app.id}/approve`, {});
  }

  async function handleReject(app: Application) {
    const id = app.id;
    const reason = (reasonByApplication[id] ?? "").trim();
    if (!reason) {
      setErrorByApplication((prev) => ({ ...prev, [id]: "却下理由を入力してください。" }));
      return;
    }
    await runAction(app, "却下", `/api/admin/applications/${id}/reject`, {
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ reason }),
    });
  }

  const noticeList =
    notices.length > 0 ? (
      <div className="mt-2 rounded border border-gray-300 bg-gray-50 p-3 text-sm text-gray-900">
        <p className="font-medium">申請者への連絡</p>
        <ul className="mt-2 flex flex-col gap-3">
          {notices.map((n) => {
            const message = n.contact ? buildContactMessage(n.contact) : null;
            const copyState = copyStateByKey[n.key];
            const label = n.contact ? CONTACT_RESULT_LABEL[n.contact.result] : n.action;
            if (n.unknown) {
              return (
                <li key={n.key} className="rounded border border-yellow-400 bg-yellow-50 p-3 text-yellow-900">
                  {n.applicantName} 様 ・ {n.action}
                  <p className="mt-1 font-medium">{UNKNOWN_RESULT_MESSAGE}</p>
                  <p className="mt-1">
                    宛先: <span className="select-all font-mono">{n.applicantEmail}</span>
                  </p>
                </li>
              );
            }
            if (n.mail?.status === "sent") {
              return (
                <li key={n.key} className="rounded border border-green-300 bg-green-50 p-3 text-green-900">
                  {n.applicantName} 様 ・ {label}
                  <p className="mt-1">
                    申請者へ結果をメールで送りました(
                    <span className="select-all font-mono">{n.applicantEmail}</span>)
                  </p>
                </li>
              );
            }
            if (n.mail?.status === "held") {
              // 保留分はあとでまとめて送るため、手動連絡の文面は出さない(二重連絡を避ける)
              return (
                <li key={n.key} className="rounded border border-blue-300 bg-blue-50 p-3 text-blue-900">
                  {n.applicantName} 様 ・ {label}
                  <p className="mt-1">
                    却下メールは保留中です(送信停止中)。下の「保留中の却下メール」からまとめて送るか、却下を取り消せます。
                  </p>
                </li>
              );
            }
            return (
              <li key={n.key} className="rounded border border-yellow-400 bg-yellow-50 p-3 text-yellow-900">
                <p>
                  {n.applicantName} 様 ・ {label}
                </p>
                <p className="mt-1 font-medium">
                  {n.mail?.uncertain
                    ? "メールが届いている可能性があります。申請者に確認のうえ必要なら手動連絡してください"
                    : "メールを送れませんでした。下の文面で手動連絡してください"}
                </p>
                {n.mail?.error && <p className="mt-1 text-xs">理由: {n.mail.error}</p>}
                <p className="mt-1">
                  宛先: <span className="select-all font-mono">{n.applicantEmail}</span>
                </p>
                {n.contact && message ? (
                  <>
                    <p className="mt-1">
                      件名: <span className="select-all">{CONTACT_SUBJECT[n.contact.result]}</span>
                    </p>
                    <textarea
                      readOnly
                      value={message}
                      rows={message.split("\n").length}
                      onFocus={(e) => e.currentTarget.select()}
                      className="mt-2 w-full resize-y rounded border border-gray-300 bg-white p-2 text-xs text-gray-900"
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
                    文面を作れませんでした。{n.action}したことを申請者へ直接連絡してください。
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
              {hasUrlLikeName(app.applicant_name) && (
                <p className="mt-1 inline-block rounded border border-orange-400 bg-orange-50 px-2 py-0.5 text-xs text-orange-900">
                  名前にURLのような文字列があります(なりすまし送信に注意)
                </p>
              )}
              <p className="text-gray-500">{app.applicant_email}</p>
              <p className="text-gray-500">
                {app.media_type === "image"
                  ? `画像(${app.video_duration_seconds.toFixed(0)}秒間表示)`
                  : `動画・尺: ${app.video_duration_seconds.toFixed(1)}秒`}
              </p>
              {magi?.[app.id] && <MagiSummary card={magi[app.id]} applicationId={app.id} />}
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

            <label className="flex w-full flex-col gap-1 text-sm">
              却下理由(申請者へのメールにそのまま載ります)
              <textarea
                className="rounded border px-2 py-1.5 text-sm"
                rows={3}
                maxLength={MAX_REJECTION_REASON_LENGTH}
                value={reasonByApplication[app.id] ?? ""}
                onChange={(e) =>
                  setReasonByApplication((prev) => ({ ...prev, [app.id]: e.target.value }))
                }
              />
            </label>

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

// AIの一次確認の結果。参考として出すだけで、承認・却下の操作には関わらない
function MagiSummary({ card, applicationId }: { card: MagiCard; applicationId: string }) {
  return (
    <div className="mt-2 rounded border border-dashed border-gray-300 p-2 text-xs">
      <p className="flex flex-wrap items-center gap-2">
        <span className="text-gray-500">AIの一次確認(参考)</span>
        <span className={`rounded border px-2 py-0.5 ${MAGI_BADGE_CLASS[card.status]}`}>{card.label}</span>
        {card.canRerun && <MagiRerunButton applicationId={applicationId} />}
      </p>
      {card.items.length > 0 && (
        <ul className="mt-1 list-disc pl-5 text-gray-700">
          {card.items.map((item, i) => (
            <li key={i}>{item}</li>
          ))}
        </ul>
      )}
    </div>
  );
}
