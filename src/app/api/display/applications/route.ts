import { NextResponse, after } from "next/server";
import { createServiceRoleClient } from "@/lib/supabase/server";
import { expireOverdueApplications } from "@/lib/expireApplications";
import { cleanupStaleIncomingUploadsThrottled } from "@/lib/uploads";

// ラズパイの表示クライアントが定期的に叩く公開エンドポイント。認証不要。
// 60秒毎のポーリングに相乗りして、掲載期間切れの自動expired移行もここで行う。
// 公開されるため、申請者名などの個人情報は返さない。
export async function GET() {
  const supabase = createServiceRoleClient();

  // 未確定アップロードの掃除(管理画面を開かない日も消えるように)。応答を遅らせないよう after で
  // 応答後に回し、10分に1回まで間引く。失敗しても表示には影響させない
  after(() => cleanupStaleIncomingUploadsThrottled(supabase));

  // 期限処理が失敗しても表示は止めない(エラーは関数内でログに出る)
  try {
    await expireOverdueApplications(supabase);
  } catch (err) {
    console.error("[display] 期限処理で例外", err);
  }

  const { data, error } = await supabase
    .from("applications")
    .select("id, video_path, display_order, media_type, video_duration_seconds")
    .eq("status", "displaying")
    .order("display_order", { ascending: true });

  if (error) {
    console.error("[display] 表示中一覧の取得に失敗", error);
    return NextResponse.json({ error: "取得に失敗しました。" }, { status: 500 });
  }

  const { data: settings, error: settingsError } = await supabase
    .from("display_settings")
    .select("orientation")
    .eq("id", 1)
    .maybeSingle();
  if (settingsError) console.error("[display] 表示設定の取得に失敗", settingsError);

  const items = (data ?? []).map((a) => ({
    id: a.id,
    videoUrl: supabase.storage.from("videos").getPublicUrl(a.video_path).data.publicUrl,
    order: a.display_order,
    mediaType: a.media_type,
    durationSeconds: a.video_duration_seconds,
  }));

  return NextResponse.json({ items, orientation: settings?.orientation ?? "landscape" });
}
