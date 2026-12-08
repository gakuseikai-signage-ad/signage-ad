"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";

// 却下メールを送るかどうか。止めている間の却下メールは送らずに保留として残る(承認メールは常に送る)
export default function RejectMailToggle({ enabled }: { enabled: boolean }) {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleChange(next: boolean) {
    if (next === enabled) return;
    setPending(true);
    setError(null);
    try {
      const res = await fetch("/api/admin/settings/reject-mail", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled: next }),
      });
      if (res.ok) {
        router.refresh();
      } else {
        const body = await res.json().catch(() => ({}));
        setError(body.error ?? "更新に失敗しました。");
      }
    } catch {
      // 通信の失敗(切り替わったかは分からない)。ボタンは finally で押せる状態に戻す
      setError("通信に失敗しました。画面を更新して、設定が切り替わったか確認してください。");
    } finally {
      setPending(false);
    }
  }

  return (
    <div className="mt-2 flex flex-wrap items-center gap-2">
      <button
        onClick={() => handleChange(true)}
        disabled={pending}
        className={`rounded px-3 py-1.5 text-sm ${
          enabled ? "bg-blue-700 text-white" : "border text-gray-600"
        } disabled:opacity-40`}
      >
        送る
      </button>
      <button
        onClick={() => handleChange(false)}
        disabled={pending}
        className={`rounded px-3 py-1.5 text-sm ${
          !enabled ? "bg-blue-700 text-white" : "border text-gray-600"
        } disabled:opacity-40`}
      >
        止める(保留にする)
      </button>
      {error && <p className="text-sm text-red-600">{error}</p>}
    </div>
  );
}
