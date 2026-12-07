// ALLOWED_ADMIN_EMAILS は呼ぶたびに読み直す(env を変えたあと、既存セッションにも効かせるため)
export function getAllowedAdminEmails(): string[] {
  return (process.env.ALLOWED_ADMIN_EMAILS ?? "")
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
}

export function isAllowedAdminEmail(email: string | null | undefined): boolean {
  if (!email) return false;
  return getAllowedAdminEmails().includes(email.toLowerCase());
}
