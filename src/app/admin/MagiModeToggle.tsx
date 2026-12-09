"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import type { MagiMode } from "@/lib/magi/config";

// MAGI(AIの一次確認)のモード。今の段階で選べるのは「停止」「記録だけ」「判定を表示」
const OPTIONS: { mode: MagiMode; label: string; enabled: boolean }[] = [
  { mode: "off", label: "停止", enabled: true },
  { mode: "log_only", label: "記録だけ", enabled: true },
  { mode: "show", label: "判定を表示", enabled: true },
  { mode: "auto", label: "自動承認", enabled: false },
];

export default function MagiModeToggle({ mode }: { mode: MagiMode }) {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleChange(next: MagiMode) {
    if (next === mode) return;
    setPending(true);
    setError(null);
    try {
      const res = await fetch("/api/admin/settings/magi-mode", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mode: next }),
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
    <div className="mt-2">
      <div className="flex flex-wrap items-center gap-2">
        {OPTIONS.map((o) => (
          <button
            key={o.mode}
            onClick={() => handleChange(o.mode)}
            disabled={pending || !o.enabled}
            className={`rounded px-3 py-1.5 text-sm ${
              mode === o.mode ? "bg-blue-700 text-white" : "border text-gray-600"
            } disabled:opacity-40`}
          >
            {o.label}
          </button>
        ))}
      </div>
      <p className="mt-1 text-xs text-gray-500">「自動承認」は試行の結果を見てから有効にします(今は選べません)。</p>
      {error && <p className="mt-1 text-sm text-red-600">{error}</p>}
    </div>
  );
}
