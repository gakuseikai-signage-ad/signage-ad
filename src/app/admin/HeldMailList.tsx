"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { MAX_HELD_IDS_PER_REQUEST } from "@/lib/heldMailIds";

export type HeldMail = {
  id: string;
  applicationId: string | null; // 申請が消えていれば null
  applicantName: string;
  recipient: string;
  createdAtLabel: string; // 表示用の日時(日本時間)
};

const UNKNOWN_RESULT_MESSAGE = "結果が分かりません。画面を更新して状態を確認してください";
const DISCARD_NOTE = "破棄した申請者には結果が届きません(必要なら手動で連絡してください)";
const FILE_DELETE_NOTE = "却下した申請のファイルも削除され、却下を取り消せなくなります";

// API を呼び、JSON の本文を返す。通信の失敗・JSON でない応答は null(処理されたか分からない)。
// 5xx は、サーバーが理由(error)を返したときだけその文を出し、それ以外は null とする
async function postJson(
  url: string,
  payload: unknown
): Promise<{ ok: boolean; body: Record<string, unknown> } | null> {
  let res: Response;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
  } catch {
    return null;
  }
  const body: unknown = await res.json().catch(() => null);
  if (!body || typeof body !== "object") return null;
  const record = body as Record<string, unknown>;
  if (res.status >= 500) {
    return typeof record.error === "string" ? { ok: false, body: { error: record.error } } : null;
  }
  return { ok: res.ok, body: record };
}

function num(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
}

function errorText(body: Record<string, unknown>, fallback: string): string {
  return typeof body.error === "string" ? body.error : fallback;
}

type Totals = { sent: number; discarded: number; failed: number; uncertain: number };

function describeTotals(t: Totals, remaining: number): string {
  const parts = [`送信 ${t.sent}件`];
  if (t.discarded) parts.push(`却下でなくなったため破棄 ${t.discarded}件`);
  if (t.failed - t.uncertain > 0) parts.push(`送れなかった ${t.failed - t.uncertain}件(保留のまま)`);
  if (t.uncertain) parts.push(`送信できたか不明 ${t.uncertain}件(要確認)`);
  if (remaining > 0) parts.push(`残り ${remaining}件`);
  return parts.join("・");
}

// 却下メールの送信を止めていた間に保留になったメールの一覧と、まとめて送る・破棄する操作。
// 操作するのは画面に出ている行(mails)だけ。開いた後に増えた保留分は、画面を更新してから扱う
export default function HeldMailList({
  mails,
  uncertainMails,
}: {
  mails: HeldMail[];
  uncertainMails: HeldMail[]; // 送信を始めたまま終わらなかった行(送れたか分からない)
}) {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const [progress, setProgress] = useState<string | null>(null);
  const [message, setMessage] = useState<{ text: string; isError: boolean } | null>(null);

  // 画面に出ている行を、上限件ずつ、残りが無くなるか止まるまで送り続ける
  async function handleSend() {
    if (!window.confirm(`保留中の却下メール(${mails.length}件)を申請者へ送ります。よろしいですか?`)) return;
    setPending(true);
    setMessage(null);
    const totals: Totals = { sent: 0, discarded: 0, failed: 0, uncertain: 0 };
    const skipped = new Set<string>(); // 送り直しても同じ理由で失敗する行
    let queue = mails.map((m) => m.id);
    let stop: string | null = null;

    while (queue.length > 0) {
      setProgress(`送信中… ${describeTotals(totals, queue.length)}(対象 ${mails.length}件)`);
      const chunk = queue.slice(0, MAX_HELD_IDS_PER_REQUEST);
      const rest = queue.slice(MAX_HELD_IDS_PER_REQUEST);
      const result = await postJson("/api/admin/notifications/held/send", { ids: chunk });
      if (!result) {
        stop = UNKNOWN_RESULT_MESSAGE;
        break;
      }
      const body = result.body;
      if (typeof body.sent !== "number") {
        stop = errorText(body, "送信に失敗しました。");
        break;
      }
      totals.sent += num(body.sent);
      totals.discarded += num(body.discarded);
      totals.failed += num(body.failed);
      totals.uncertain += num(body.uncertain);
      const newlySkipped = stringList(body.skippedIds).filter((id) => !skipped.has(id));
      newlySkipped.forEach((id) => skipped.add(id));
      if (!Array.isArray(body.remainingIds) || typeof body.remaining !== "number") {
        // 残りを数えられなかった。続けると同じ行を何度も扱い得るため止める
        stop = typeof body.error === "string" ? body.error : UNKNOWN_RESULT_MESSAGE;
        break;
      }
      const chunkRemaining = stringList(body.remainingIds).filter((id) => !skipped.has(id));
      queue = [...chunkRemaining, ...rest];
      if (typeof body.error === "string") {
        stop = body.error;
        break;
      }
      const progressed = num(body.sent) + num(body.discarded) + newlySkipped.length > 0;
      if (!progressed && chunkRemaining.length > 0) {
        stop = "送信が進まなかったため止めました。画面を更新してから、もう一度試してください";
        break;
      }
    }

    setProgress(null);
    setPending(false);
    const summary = describeTotals(totals, stop ? queue.length : 0);
    setMessage(
      stop ? { text: `${summary}。${stop}`, isError: true } : { text: summary, isError: totals.failed > 0 }
    );
    router.refresh();
  }

  async function handleDiscard() {
    if (
      !window.confirm(
        `保留中の却下メール(${mails.length}件)を送らずに破棄します。${DISCARD_NOTE}。${FILE_DELETE_NOTE}。よろしいですか?`
      )
    ) {
      return;
    }
    setPending(true);
    setMessage(null);
    const ids = mails.map((m) => m.id);
    let discarded = 0;
    let stop: string | null = null;
    for (let i = 0; i < ids.length; i += MAX_HELD_IDS_PER_REQUEST) {
      setProgress(`破棄中… ${discarded}件(対象 ${ids.length}件)`);
      const result = await postJson("/api/admin/notifications/held/discard", {
        ids: ids.slice(i, i + MAX_HELD_IDS_PER_REQUEST),
      });
      if (!result) {
        stop = UNKNOWN_RESULT_MESSAGE;
        break;
      }
      if (!result.ok) {
        stop = errorText(result.body, "破棄に失敗しました。");
        break;
      }
      discarded += num(result.body.discarded);
    }
    setProgress(null);
    setPending(false);
    setMessage(
      stop
        ? { text: `破棄 ${discarded}件。${stop}`, isError: true }
        : { text: `破棄 ${discarded}件`, isError: false }
    );
    router.refresh();
  }

  // 却下を取り消して申請を未対応に戻す(その申請の保留メールは破棄される。ファイルは残っている)
  async function handleUnreject(mail: HeldMail) {
    if (!mail.applicationId) return;
    if (
      !window.confirm(
        `${mail.applicantName} 様の却下を取り消して、申請を未対応に戻します。保留中の却下メールは送られずに破棄されます。よろしいですか?`
      )
    ) {
      return;
    }
    setPending(true);
    setMessage(null);
    const result = await postJson(`/api/admin/applications/${mail.applicationId}/unreject`, {});
    setPending(false);
    if (!result) {
      setMessage({ text: UNKNOWN_RESULT_MESSAGE, isError: true });
    } else if (result.ok) {
      setMessage({ text: `${mail.applicantName} 様の却下を取り消しました(未対応の申請に戻りました)`, isError: false });
    } else {
      setMessage({ text: errorText(result.body, "却下を取り消せませんでした。"), isError: true });
    }
    router.refresh();
  }

  async function handleUncertain(mail: HeldMail, action: "resend" | "discard") {
    const question =
      action === "resend"
        ? `${mail.applicantName} 様への却下メールは、既に届いている可能性があります。送り直すと二重に届くことがあります。送り直しますか?`
        : `${mail.applicantName} 様への却下メールを破棄します(届いたかどうかは分からないままです)。${DISCARD_NOTE}。${FILE_DELETE_NOTE}。よろしいですか?`;
    if (!window.confirm(question)) return;
    setPending(true);
    setMessage(null);
    const result = await postJson("/api/admin/notifications/held/uncertain", { id: mail.id, action });
    setPending(false);
    if (!result) {
      setMessage({ text: UNKNOWN_RESULT_MESSAGE, isError: true });
    } else if (action === "discard" || typeof result.body.sent !== "number") {
      setMessage(
        result.ok && action === "discard"
          ? { text: "破棄しました", isError: false }
          : { text: errorText(result.body, "処理に失敗しました。"), isError: true }
      );
    } else {
      const body = result.body;
      const summary = describeTotals(
        {
          sent: num(body.sent),
          discarded: num(body.discarded),
          failed: num(body.failed),
          uncertain: num(body.uncertain),
        },
        0
      );
      setMessage(
        typeof body.error === "string"
          ? { text: `${summary}。${body.error}`, isError: true }
          : { text: summary, isError: false }
      );
    }
    router.refresh();
  }

  return (
    <div className="mt-2">
      {uncertainMails.length > 0 && (
        <div className="mb-3 rounded border border-yellow-400 bg-yellow-50 p-3 text-sm text-yellow-900">
          <p className="font-medium">送信できたか不明(要確認) {uncertainMails.length}件</p>
          <p className="mt-1 text-xs">
            送信の途中で処理が止まりました。申請者に届いているか確認し、届いていなければ送り直すか、破棄して手動で連絡してください。
          </p>
          <ul className="mt-2 flex flex-col gap-1">
            {uncertainMails.map((m) => (
              <li
                key={m.id}
                className="flex flex-wrap items-center gap-2 rounded border border-yellow-300 bg-white px-3 py-2"
              >
                <span>
                  {m.applicantName} ・ <span className="font-mono">{m.recipient}</span>
                  <span className="ml-2 text-xs text-gray-500">送信開始 {m.createdAtLabel}</span>
                </span>
                <button
                  onClick={() => handleUncertain(m, "resend")}
                  disabled={pending}
                  className="rounded bg-blue-700 px-2 py-1 text-xs text-white disabled:opacity-40"
                >
                  送り直す
                </button>
                <button
                  onClick={() => handleUncertain(m, "discard")}
                  disabled={pending}
                  className="rounded border px-2 py-1 text-xs text-gray-700 disabled:opacity-40"
                >
                  破棄
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
      {mails.length === 0 ? (
        <p className="text-sm text-gray-500">保留中の却下メールはありません。</p>
      ) : (
        <>
          <ul className="flex flex-col gap-1 text-sm">
            {mails.map((m) => (
              <li key={m.id} className="flex flex-wrap items-center gap-2 rounded border px-3 py-2">
                <span>
                  {m.applicantName} ・ <span className="font-mono">{m.recipient}</span>
                  <span className="ml-2 text-xs text-gray-500">{m.createdAtLabel}</span>
                </span>
                {m.applicationId && (
                  <button
                    onClick={() => handleUnreject(m)}
                    disabled={pending}
                    className="rounded border px-2 py-1 text-xs text-gray-700 disabled:opacity-40"
                  >
                    却下を取り消す(未対応に戻す)
                  </button>
                )}
              </li>
            ))}
          </ul>
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <button
              onClick={handleSend}
              disabled={pending}
              className="rounded bg-blue-700 px-3 py-1.5 text-sm text-white disabled:opacity-40"
            >
              保留分をまとめて送る
            </button>
            <button
              onClick={handleDiscard}
              disabled={pending}
              className="rounded border px-3 py-1.5 text-sm text-gray-700 disabled:opacity-40"
            >
              保留分を破棄
            </button>
          </div>
        </>
      )}
      {progress && <p className="mt-2 text-sm text-gray-700">{progress}</p>}
      {message && (
        <p className={`mt-2 text-sm ${message.isError ? "text-red-600" : "text-gray-700"}`}>
          {message.text}
        </p>
      )}
    </div>
  );
}
