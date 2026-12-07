import { MAX_UPLOAD_BYTES, MAX_VIDEO_DURATION_SECONDS } from "@/lib/config";
import ApplyForm from "./ApplyForm";

// 上限値はサーバー側の設定(環境変数)から渡す。クライアントでは env を読めないため。
export default function ApplyPage() {
  return (
    <ApplyForm maxVideoDurationSeconds={MAX_VIDEO_DURATION_SECONDS} maxUploadBytes={MAX_UPLOAD_BYTES} />
  );
}
