import { NextResponse } from "next/server";
import { redirect } from "next/navigation";
import { auth } from "@/auth";
import { isAllowedAdminEmail } from "@/lib/adminEmails";

type RequireAdminResult =
  | { ok: true; email: string }
  | { ok: false; response: NextResponse };

// 管理用 API Route の冒頭で呼ぶ。サインイン時だけでなく毎回、許可リストと照合する。
export async function requireAdmin(): Promise<RequireAdminResult> {
  const session = await auth();
  const email = session?.user?.email;
  if (!email) {
    return {
      ok: false,
      response: NextResponse.json({ error: "認証が必要です。" }, { status: 401 }),
    };
  }
  if (!isAllowedAdminEmail(email)) {
    return {
      ok: false,
      response: NextResponse.json({ error: "この操作の権限がありません。" }, { status: 403 }),
    };
  }
  return { ok: true, email };
}

// 管理画面(Server Component)用。未認可ならサインイン画面へ送り、戻り先を付ける。
export async function requireAdminPage(callbackPath: string): Promise<string> {
  const session = await auth();
  const email = session?.user?.email;
  if (!email || !isAllowedAdminEmail(email)) {
    redirect(`/api/auth/signin?callbackUrl=${encodeURIComponent(callbackPath)}`);
  }
  return email;
}
