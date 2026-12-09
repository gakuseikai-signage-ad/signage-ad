import Link from "next/link";
import { requireAdminPage } from "@/lib/adminAuth";
import { createServiceRoleClient } from "@/lib/supabase/server";
import {
  FREE_TIER_GUARD_RATIO,
  FREE_TIER_LIMITS,
  FREE_TIER_LIMITS_CHECKED_AT,
  dailyLimitFor,
  magiModels,
} from "@/lib/magi/config";
import { readMagiMode } from "@/lib/magi/mode";
import { countRecentRequests } from "@/lib/magi/quota";
import { aggregateTrial, loadTrialRows, STATS_ROW_CAP, type HumanDecision } from "@/lib/magi/stats";
import { MAGI_STATUS_LABEL, type MagiStatus } from "@/lib/magi/status";
import MagiRerunButton from "../MagiRerunButton";

// MAGI 試行の集計。自動承認へ進めるかを決める材料(見逃しが0件であること)を見る画面。
// 承認・却下の操作はここでは行わない

const PERIODS = [
  { key: "7", label: "7日", days: 7 },
  { key: "30", label: "30日", days: 30 },
  { key: "all", label: "全期間", days: null },
] as const;

const STATUS_ORDER: MagiStatus[] = ["clear", "needs_review", "error", "interrupted", "running"];
const DECISIONS: { key: HumanDecision; label: string }[] = [
  { key: "approved", label: "承認" },
  { key: "rejected", label: "却下" },
  { key: "pending", label: "未対応" },
];

export default async function MagiTrialPage({
  searchParams,
}: {
  searchParams: Promise<{ [key: string]: string | string[] | undefined }>;
}) {
  await requireAdminPage("/admin/magi");
  const supabase = createServiceRoleClient();

  const requested = (await searchParams).days;
  const period = PERIODS.find((p) => p.key === requested) ?? PERIODS[1];

  const mode = await readMagiMode(supabase);
  const models = magiModels();
  const modelNames = [...new Set([models.A, models.B, models.C])];
  const [loaded, usage] = await Promise.all([
    loadTrialRows(supabase, period.days),
    countRecentRequests(supabase, modelNames),
  ]);
  // 未対応の申請の結果の内訳は、判定を表示のときだけ出す(記録だけの間に担当者の判断へ影響させないため)
  const stats = loaded ? aggregateTrial(loaded.rows, undefined, mode === "show") : null;

  return (
    <main className="mx-auto max-w-3xl p-8 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h1 className="text-xl font-bold">MAGI 試行の集計</h1>
        <Link href="/admin" className="text-blue-700 underline">
          管理画面へ戻る
        </Link>
      </div>
      <p className="mt-1 text-gray-500">
        AIの一次確認の結果と、担当者の判断を突き合わせます。今のモード: {modeLabel(mode)}
      </p>

      <nav className="mt-4 flex gap-2">
        {PERIODS.map((p) => (
          <Link
            key={p.key}
            href={`/admin/magi?days=${p.key}`}
            className={`rounded px-3 py-1 ${p.key === period.key ? "bg-blue-700 text-white" : "border text-gray-600"}`}
          >
            {p.label}
          </Link>
        ))}
      </nav>

      {!stats ? (
        <p className="mt-4 text-red-600">集計を取得できませんでした(移行 SQL の実行前かもしれません)。</p>
      ) : (
        <>
          {loaded?.capped && (
            <p className="mt-2 text-orange-700">件数が多いため、新しい {STATS_ROW_CAP} 件だけで数えています。</p>
          )}

          <section className="mt-6">
            <h2 className="text-lg font-semibold">試行の要点</h2>
            <ul className="mt-2 flex flex-col gap-1">
              <li>
                全員問題なしだったのに担当者が却下した件数(見逃し):{" "}
                <span className={`font-bold ${stats.missed > 0 ? "text-red-700" : ""}`}>{stats.missed}件</span>
                <span className="text-gray-500">(自動承認へ進む条件は0件)</span>
              </li>
              <li>
                要確認だったのに担当者が承認した件数: <span className="font-bold">{stats.needsReviewApproved}件</span>
              </li>
              <li>確認した申請: {stats.reviewed}件</li>
              {stats.pendingHidden > 0 && (
                <li className="text-gray-500">
                  うち未対応 {stats.pendingHidden}件(結果の内訳は「判定を表示」のときだけ出します。下の表と内訳には入りません)
                </li>
              )}
            </ul>
          </section>

          <section className="mt-6">
            <h2 className="text-lg font-semibold">結果と担当者の判断</h2>
            <table className="mt-2 w-full border-collapse text-left">
              <thead>
                <tr className="border-b">
                  <th className="py-1">AIの結果</th>
                  <th className="py-1">件数</th>
                  {DECISIONS.map((d) => (
                    <th key={d.key} className="py-1">
                      {d.label}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {STATUS_ORDER.map((s) => (
                  <tr key={s} className="border-b">
                    <td className="py-1">{MAGI_STATUS_LABEL[s]}</td>
                    <td className="py-1">{stats.byStatus[s]}</td>
                    {DECISIONS.map((d) => (
                      <td key={d.key} className="py-1">
                        {stats.cross[s][d.key]}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
            <p className="mt-1 text-xs text-gray-500">
              承認 = 表示中・待機中・期限切れ(取り下げを含む)/ 却下 = 却下 / 未対応 = まだ判断していない。期間は申請の日時で区切ります。
            </p>
          </section>

          <section className="mt-6">
            <h2 className="text-lg font-semibold">要確認になった理由の内訳</h2>
            {stats.reasons.length === 0 ? (
              <p className="mt-2 text-gray-500">ありません。</p>
            ) : (
              <ul className="mt-2 flex flex-col gap-0.5">
                {stats.reasons.map(([reason, count]) => (
                  <li key={reason}>
                    {reason}: {count}件
                  </li>
                ))}
              </ul>
            )}
            <p className="mt-1 text-xs text-gray-500">1件に理由が複数あれば、それぞれ数えます。</p>
          </section>

          {stats.interruptedPending.length > 0 && (
            <section className="mt-6">
              <h2 className="text-lg font-semibold">確認が途中で止まった未対応の申請</h2>
              <ul className="mt-2 flex flex-col gap-2">
                {stats.interruptedPending.map((a) => (
                  <li key={a.id} className="flex flex-wrap items-center gap-2">
                    <span>
                      {a.applicantName}({new Date(a.createdAt).toLocaleString("ja-JP", { timeZone: "Asia/Tokyo" })})
                    </span>
                    {mode !== "off" && <MagiRerunButton applicationId={a.id} />}
                  </li>
                ))}
              </ul>
              {mode === "off" && <p className="mt-1 text-xs text-gray-500">停止中はやり直せません。</p>}
            </section>
          )}
        </>
      )}

      <section className="mt-6">
        <h2 className="text-lg font-semibold">無料枠の使用回数(直近24時間)</h2>
        {usage === null ? (
          <p className="mt-2 text-red-600">使用回数を取得できませんでした。</p>
        ) : (
          <table className="mt-2 w-full border-collapse text-left">
            <thead>
              <tr className="border-b">
                <th className="py-1">モデル</th>
                <th className="py-1">使った回数</th>
                <th className="py-1">1日の上限</th>
                <th className="py-1">止める目安</th>
                <th className="py-1">1分の上限</th>
              </tr>
            </thead>
            <tbody>
              {modelNames.map((m) => {
                const limit = dailyLimitFor(m);
                return (
                  <tr key={m} className="border-b">
                    <td className="py-1">{m}</td>
                    <td className="py-1">{usage[m] ?? 0}</td>
                    <td className="py-1">{limit}</td>
                    <td className="py-1">{Math.floor(limit * FREE_TIER_GUARD_RATIO)}</td>
                    <td className="py-1">{FREE_TIER_LIMITS[m]?.rpm ?? "不明"}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
        <p className="mt-1 text-xs text-gray-500">
          上限は {FREE_TIER_LIMITS_CHECKED_AT} に AI Studio で確認した値(環境変数 MAGI_DAILY_LIMITS で上書き)。
          実際に呼んだ回数(成功・失敗とも)を数えます。無料枠は太平洋時間の0時に戻りますが、ここでは控えめに直近24時間で数えます。
          次の1件で止める目安を超えるときは、AIを呼ばずに要確認にします。
        </p>
      </section>
    </main>
  );
}

function modeLabel(mode: string): string {
  return mode === "off" ? "停止" : mode === "log_only" ? "記録だけ" : mode === "show" ? "判定を表示" : mode;
}
