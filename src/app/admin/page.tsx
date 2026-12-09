import Link from "next/link";
import { signOut } from "@/auth";
import { requireAdminPage } from "@/lib/adminAuth";
import { MAX_DISPLAY_SLOTS } from "@/lib/config";
import { createServiceRoleClient } from "@/lib/supabase/server";
import { expireOverdueApplications } from "@/lib/expireApplications";
import { cleanupStaleIncomingUploads } from "@/lib/uploads";
import { Application } from "@/lib/types";
import { formatMonthLabel, getExpiredAt, getMonthKey } from "@/lib/expiry";
import { isRejectMailEnabled, listUncertainHeldMails } from "@/lib/notify";
import { readMagiMode } from "@/lib/magi/mode";
import { loadPendingMagiCards } from "@/lib/magi/show";
import ApplicationList from "./ApplicationList";
import DisplayingList from "./DisplayingList";
import OrientationToggle from "./OrientationToggle";
import RejectMailToggle from "./RejectMailToggle";
import MagiModeToggle from "./MagiModeToggle";
import HeldMailList, { HeldMail } from "./HeldMailList";

export default async function AdminPage() {
  // proxy でも確認しているが、ページ側でも毎回許可リストと照合する
  const adminEmail = await requireAdminPage("/admin");
  const supabase = createServiceRoleClient();

  await expireOverdueApplications(supabase);
  await cleanupStaleIncomingUploads(supabase);

  const { data: applications, error: applicationsError } = await supabase
    .from("applications")
    // 使う列だけを読む(MAGI の判定の列は、判定を表示するときだけ下で別に読む。記録だけの間に画面のデータへ載せないため)
    .select(
      "id, applicant_name, applicant_email, applicant_type, video_path, video_duration_seconds, media_type, status, rejection_reason, display_order, reviewed_by, reviewed_at, requested_display_days, displaying_started_at, expired_at, created_at"
    )
    .order("created_at", { ascending: true });
  if (applicationsError) console.error("[admin] 申請一覧の取得に失敗", applicationsError);

  const { data: settings } = await supabase
    .from("display_settings")
    .select("orientation")
    .eq("id", 1)
    .maybeSingle();
  const orientation = (settings?.orientation ?? "landscape") as "landscape" | "portrait";

  // 却下メールの設定と保留分は別に読む(移行 SQL の実行前でも、向きの設定や一覧が壊れないように)
  const rejectMailEnabled = await isRejectMailEnabled(supabase);
  // MAGI のモードも別に読む(列が無ければ off)。記録だけ(log_only)・停止の間は、申請一覧に判定を出さない
  // (結果の列も読まず、画面のデータにも載せない)。判定を表示(show)のときだけ、未対応の申請ぶんを読む
  const magiMode = await readMagiMode(supabase);
  const magiCards = magiMode === "show" ? await loadPendingMagiCards(supabase) : null;
  const { data: heldRows, error: heldError } = await supabase
    .from("notification_logs")
    .select("id, application_id, recipient, created_at, applications(applicant_name)")
    .eq("status", "held")
    .is("resolved_at", null)
    .order("created_at", { ascending: true });
  if (heldError) console.error("[admin] 保留メールの取得に失敗", heldError);
  const toHeldMail = (row: {
    id: string;
    applicationId: string | null;
    recipient: string;
    applications: unknown;
    at: string | null;
  }): HeldMail => {
    // 埋め込みは型の上で配列にもなり得るため、どちらでも名前を取り出す
    const app = row.applications as { applicant_name?: string } | { applicant_name?: string }[] | null;
    const applicantName = (Array.isArray(app) ? app[0] : app)?.applicant_name ?? "(申請が見つかりません)";
    return {
      id: row.id,
      applicationId: row.applicationId,
      applicantName,
      recipient: row.recipient,
      createdAtLabel: row.at
        ? new Date(row.at).toLocaleString("ja-JP", { timeZone: "Asia/Tokyo" })
        : "(日時不明)",
    };
  };
  const heldMails: HeldMail[] = (heldRows ?? []).map((row) =>
    toHeldMail({
      id: row.id,
      applicationId: row.application_id,
      recipient: row.recipient,
      applications: row.applications,
      at: row.created_at,
    })
  );
  // 送信を始めたまま終わらなかった行(送れたか分からない)。担当者に確認してもらう
  const uncertainRows = await listUncertainHeldMails(supabase);
  const uncertainMails: HeldMail[] = (uncertainRows ?? []).map((row) =>
    toHeldMail({
      id: row.id,
      applicationId: row.application_id,
      recipient: row.recipient,
      applications: row.applications,
      at: row.resolved_at,
    })
  );

  const all = (applications ?? []) as Application[];
  const withVideoUrl = all.map((a) => ({
    ...a,
    videoUrl: supabase.storage.from("videos").getPublicUrl(a.video_path).data.publicUrl,
  }));
  const pending = withVideoUrl.filter((a) => a.status === "pending");
  const displaying = withVideoUrl.filter((a) => a.status === "displaying");
  const queued = withVideoUrl.filter((a) => a.status === "queued");
  const expired = withVideoUrl.filter((a) => a.status === "expired");

  // 期限切れは表示終了日の月ごとにまとめ、新しい月から並べる(終了日不明は末尾)
  const expiredByMonth = new Map<string, typeof expired>();
  for (const a of expired) {
    const expiredAt = getExpiredAt(a);
    const key = expiredAt ? getMonthKey(expiredAt) : "unknown";
    expiredByMonth.set(key, [...(expiredByMonth.get(key) ?? []), a]);
  }
  const expiredGroups = [...expiredByMonth.entries()]
    .sort(([a], [b]) => (a === "unknown" ? 1 : b === "unknown" ? -1 : b.localeCompare(a)))
    .map(([key, apps]) => ({
      key,
      label: key === "unknown" ? "終了日不明" : formatMonthLabel(key),
      applications: apps.sort(
        (x, y) => (getExpiredAt(y)?.getTime() ?? 0) - (getExpiredAt(x)?.getTime() ?? 0)
      ),
    }));

  return (
    <main className="mx-auto max-w-3xl p-8">
      {applicationsError && (
        <p className="mb-4 rounded border border-red-300 bg-red-50 p-3 text-sm text-red-800">
          申請一覧を取得できませんでした。時間をおいて再読み込みしてください。
        </p>
      )}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h1 className="text-xl font-bold">サイネージ申請 管理画面</h1>
        <div className="flex items-center gap-4">
          <Link
            href="/apply"
            target="_blank"
            className="text-sm text-blue-700 underline"
          >
            申請フォームを開く
          </Link>
          <Link
            href="/display"
            target="_blank"
            className="text-sm text-blue-700 underline"
          >
            表示画面を開く
          </Link>
          <form
            action={async () => {
              "use server";
              await signOut();
            }}
          >
            <button className="text-sm text-gray-500 underline" type="submit">
              {adminEmail} をログアウト
            </button>
          </form>
        </div>
      </div>

      <section className="mt-8">
        <h2 className="text-lg font-semibold">表示の向き</h2>
        <OrientationToggle orientation={orientation} />
      </section>

      <section className="mt-8">
        <h2 className="text-lg font-semibold">却下メールを送る(試運転中は停止)</h2>
        <p className="mt-1 text-sm text-gray-500">
          止めている間の却下メールは送らずに保留になります。承認のメールは常に送ります。
        </p>
        <RejectMailToggle enabled={rejectMailEnabled} />
      </section>

      <section className="mt-8">
        <h2 className="text-lg font-semibold">MAGI(AIの一次確認)</h2>
        <p className="mt-1 text-sm text-gray-500">
          記録だけの間は、AIの確認結果を残すだけで、この画面には出しません。判定を表示にすると、未対応の申請にAIの結果と理由を参考として出します。どのモードでも、承認・却下は今までどおり担当者が行います。
        </p>
        <MagiModeToggle mode={magiMode} />
        <p className="mt-2 text-sm">
          <Link href="/admin/magi" className="text-blue-700 underline">
            MAGI 試行の集計を見る
          </Link>
        </p>
      </section>

      <section className="mt-8">
        <h2 className="text-lg font-semibold">保留中の却下メール ({heldMails.length}件)</h2>
        {uncertainRows === null && (
          <p className="mt-2 text-sm text-red-600">送信できたか不明なメールの一覧を取得できませんでした。</p>
        )}
        {heldError ? (
          <p className="mt-2 text-sm text-red-600">保留中のメールを取得できませんでした。</p>
        ) : (
          <HeldMailList mails={heldMails} uncertainMails={uncertainMails} />
        )}
      </section>

      <section className="mt-8">
        <h2 className="text-lg font-semibold">未対応の申請 ({pending.length}件)</h2>
        {magiMode === "show" && magiCards === null && (
          <p className="mt-2 text-sm text-red-600">AIの確認結果を取得できませんでした(申請の操作はできます)。</p>
        )}
        <ApplicationList applications={pending} magi={magiCards ?? undefined} />
      </section>

      <section className="mt-10">
        <h2 className="text-lg font-semibold">
          表示中 ({displaying.length}件 / 上限{MAX_DISPLAY_SLOTS}件)
        </h2>
        <DisplayingList applications={displaying} />
      </section>

      <section className="mt-10">
        <h2 className="text-lg font-semibold">待機キュー ({queued.length}件)</h2>
        <ul className="mt-2 text-sm text-gray-600">
          {queued.map((a) => (
            <li key={a.id}>{a.applicant_name}</li>
          ))}
        </ul>
      </section>

      <section className="mt-10">
        <h2 className="text-lg font-semibold">期限切れ ({expired.length}件)</h2>
        <p className="mt-1 text-sm text-gray-500">
          希望掲載期間を過ぎて自動的に掲示を終了した申請です。再掲示する場合は表示中・待機キューに戻し、不要なものは削除してください。
        </p>
        {expiredGroups.length === 0 ? (
          <p className="mt-2 text-sm text-gray-500">期限切れの申請はありません。</p>
        ) : (
          <div className="mt-4 flex flex-col gap-3">
            {expiredGroups.map((group, i) => (
              <details key={group.key} open={i === 0} className="rounded border">
                <summary className="cursor-pointer select-none px-4 py-2 font-medium">
                  {group.label} ({group.applications.length}件)
                </summary>
                <div className="px-4 pb-4">
                  <DisplayingList applications={group.applications} />
                </div>
              </details>
            ))}
          </div>
        )}
      </section>
    </main>
  );
}
