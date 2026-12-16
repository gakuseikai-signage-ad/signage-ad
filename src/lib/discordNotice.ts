// 学生会の Discord サーバーの連絡用チャンネルへ、新しい申請が届いたことを知らせる。
// 常駐のボットは Vercel では動かせないので、チャンネルの Webhook(送るだけ)で投稿する。
// DISCORD_WEBHOOK_URL が未設定なら何もしない。失敗しても申請の受け付けには影響させない(記録だけ残す)。
// 氏名・メールアドレスは載せない(Discord に個人情報を残さないため)。承認・却下は管理画面で行う。

const TIMEOUT_MS = 8_000;

type NoticeInput = {
  applicationId: string;
  applicantType: string;
  mediaType: string;
  requestedDisplayDays: number;
  // 申請を受けたリクエストの URL(環境変数が無いとき、管理画面リンクのオリジンに使う)
  requestUrl: string;
};

export async function notifyDiscordNewApplication(input: NoticeInput): Promise<boolean> {
  const webhook = process.env.DISCORD_WEBHOOK_URL?.trim();
  if (!webhook) return false;
  try {
    // 呼び先は discord.com の Webhook だけに限る(環境変数の設定ミスで別のところへ送らないため)
    const url = new URL(webhook);
    if (
      url.protocol !== "https:" ||
      !["discord.com", "discordapp.com"].includes(url.hostname) ||
      !url.pathname.startsWith("/api/webhooks/")
    ) {
      console.error("[discord] DISCORD_WEBHOOK_URL が Discord の Webhook の形ではありません");
      return false;
    }
    const adminUrl = adminPageUrl(input.requestUrl);
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        username: "サイネージ申請通知",
        // @everyone などのメンションが文面に紛れても鳴らさない
        allowed_mentions: { parse: [] },
        embeds: [
          {
            title: "サイネージ広告の申請が届きました(承認待ち)",
            description: `承認・却下は管理画面で行ってください。\n${adminUrl}`,
            color: 0xf5a623,
            fields: [
              { name: "申請者の区分", value: input.applicantType === "group" ? "団体" : "個人", inline: true },
              { name: "種類", value: input.mediaType === "video" ? "動画" : "画像", inline: true },
              { name: "希望の掲載日数", value: `${input.requestedDisplayDays}日`, inline: true },
            ],
            footer: { text: `申請ID: ${input.applicationId}` },
            timestamp: new Date().toISOString(),
          },
        ],
      }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
      redirect: "error",
    });
    if (!res.ok) {
      console.error("[discord] 通知の投稿に失敗", { status: res.status });
      return false;
    }
    return true;
  } catch (err) {
    // 例外の中身には Webhook の URL(秘密)が含まれることがあるので、種類だけを残す
    console.error("[discord] 通知の投稿中に例外", err instanceof Error ? err.name : "unknown");
    return false;
  }
}

// 管理画面の URL。候補のうち、最初に URL として読めるものを使う
function adminPageUrl(requestUrl: string): string {
  const candidates = [process.env.DISCORD_ADMIN_BASE_URL, process.env.MAGI_BASE_URL, requestUrl];
  for (const candidate of candidates) {
    const base = candidate?.trim();
    if (!base) continue;
    try {
      const url = new URL("/admin", base);
      if (url.protocol === "https:" || url.protocol === "http:") return url.toString();
    } catch {
      // 次の候補を使う
    }
  }
  return "/admin";
}
