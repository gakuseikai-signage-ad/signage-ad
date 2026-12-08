import type { createServiceRoleClient } from "@/lib/supabase/server";
import { isMagiMode, type MagiMode } from "./config";

type SupabaseServiceClient = ReturnType<typeof createServiceRoleClient>;

// display_settings.magi_mode を読む。列が無い(移行 SQL の実行前)・読めないときは off として扱う
export async function readMagiMode(supabase: SupabaseServiceClient): Promise<MagiMode> {
  try {
    const { data, error } = await supabase
      .from("display_settings")
      .select("magi_mode")
      .eq("id", 1)
      .maybeSingle();
    if (error) {
      console.error("[magi] モード設定の取得に失敗(off として扱う)", error.message);
      return "off";
    }
    const mode = (data as { magi_mode?: unknown } | null)?.magi_mode;
    return isMagiMode(mode) ? mode : "off";
  } catch (err) {
    console.error("[magi] モード設定の取得中に例外(off として扱う)", err);
    return "off";
  }
}
