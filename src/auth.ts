import NextAuth from "next-auth";
import Google from "next-auth/providers/google";
import { isAllowedAdminEmail } from "@/lib/adminEmails";

export const { handlers, auth, signIn, signOut } = NextAuth({
  providers: [
    Google({
      clientId: process.env.GOOGLE_CLIENT_ID,
      clientSecret: process.env.GOOGLE_CLIENT_SECRET,
    }),
  ],
  callbacks: {
    // 許可リストにないアカウントはサインインさせない。ページ・API 側でも毎回 requireAdmin で照合する。
    async signIn({ user }) {
      return isAllowedAdminEmail(user.email);
    },
  },
});
