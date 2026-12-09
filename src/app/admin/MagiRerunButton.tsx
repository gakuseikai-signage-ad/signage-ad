"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";

// 「AIの確認をやり直す」。確認が途中で止まった申請(またはまだ確認していない申請)に出す
export default function MagiRerunButton({ applicationId }: { applicationId: string }) {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  async function handleClick() {
    setPending(true);
    setMessage(null);
    try {
      const res = await fetch(`/api/admin/applications/${applicationId}/magi-rerun`, { method: "POST" });
      const body = await res.json().catch(() => ({}));
      if (res.ok) {
        setMessage("確認を始めました。1分ほどたってから画面を更新してください。");
        router.refresh();
      } else {
        setMessage(body.error ?? "やり直せませんでした。画面を更新してください。");
      }
    } catch {
      setMessage("通信に失敗しました。画面を更新して状態を確認してください。");
    } finally {
      setPending(false);
    }
  }

  return (
    <span className="inline-flex flex-wrap items-center gap-2">
      <button
        onClick={handleClick}
        disabled={pending}
        className="rounded border border-gray-400 px-2 py-0.5 text-xs text-gray-700 disabled:opacity-40"
      >
        AIの確認をやり直す
      </button>
      {message && <span className="text-xs text-gray-600">{message}</span>}
    </span>
  );
}
