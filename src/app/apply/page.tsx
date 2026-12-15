import { MAX_UPLOAD_BYTES, MAX_VIDEO_DURATION_SECONDS } from "@/lib/config";
import { readMagiMode } from "@/lib/magi/mode";
import { createServiceRoleClient } from "@/lib/supabase/server";
import ApplyForm from "./ApplyForm";

// MAGI のモードをリクエストごとに読むため、ビルド時に固定しない
export const dynamic = "force-dynamic";

// 上限値と AI 確認の有無はサーバー側で読んで渡す。クライアントでは env や設定を直接読めないため。
export default async function ApplyPage() {
  const mode = await readMagiMode(createServiceRoleClient());
  return (
    <ApplyForm
      maxVideoDurationSeconds={MAX_VIDEO_DURATION_SECONDS}
      maxUploadBytes={MAX_UPLOAD_BYTES}
      aiReview={mode !== "off"}
    />
  );
}
