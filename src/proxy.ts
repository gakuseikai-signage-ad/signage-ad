import { NextResponse } from "next/server";
import { auth } from "@/auth";
import { isAllowedAdminEmail } from "@/lib/adminEmails";

// /admin への未認可アクセスをサインインへ送る。サインイン後に元のページへ戻れるよう callbackUrl を付ける。
// (ページ側でも requireAdminPage で照合する。API は各 route の requireAdmin で照合する)
export default auth((req) => {
  if (!isAllowedAdminEmail(req.auth?.user?.email)) {
    const signInUrl = new URL("/api/auth/signin", req.nextUrl.origin);
    signInUrl.searchParams.set("callbackUrl", `${req.nextUrl.pathname}${req.nextUrl.search}`);
    return NextResponse.redirect(signInUrl);
  }
});

export const config = {
  matcher: ["/admin", "/admin/:path*"],
};
