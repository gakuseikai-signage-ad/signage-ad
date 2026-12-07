import { MAX_VIDEO_DURATION_SECONDS } from "@/lib/config";
import DisplayClient from "./DisplayClient";

export default function DisplayPage() {
  return <DisplayClient maxVideoDurationSeconds={MAX_VIDEO_DURATION_SECONDS} />;
}
