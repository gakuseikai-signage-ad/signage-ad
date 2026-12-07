import nodemailer from "nodemailer";
import { Resend } from "resend";
import { rejectionReasonLabel } from "@/lib/rejectionReasons";
import { formatDate } from "@/lib/expiry";

// 送信経路: GMAIL_USER と GMAIL_APP_PASSWORD が両方あれば Gmail SMTP、無ければ Resend(Gmail 未設定時の予備)。
// どちらも未設定なら送らない。戻り値は送信できたかどうか。失敗しても呼び出し側の承認・却下処理は成功させる。
// nodemailer は Node.js ランタイムが必要(呼び出し元の route は既定の Node.js ランタイムで動く)。
async function sendMail(to: string, subject: string, lines: string[]): Promise<boolean> {
  const text = lines.join("\n");
  const gmailUser = process.env.GMAIL_USER?.trim();
  // アプリパスワードは「abcd efgh ijkl mnop」のように空白入りで貼られることがあるため除去する
  const gmailPassword = process.env.GMAIL_APP_PASSWORD?.replace(/\s+/g, "");
  if (gmailUser && gmailPassword) {
    return sendViaGmail(gmailUser, gmailPassword, to, subject, text);
  }
  return sendViaResend(to, subject, text);
}

async function sendViaGmail(
  user: string,
  pass: string,
  to: string,
  subject: string,
  text: string
): Promise<boolean> {
  const fromName = process.env.MAIL_FROM_NAME?.trim() || "学生会サイネージ";
  try {
    const transporter = nodemailer.createTransport({
      host: "smtp.gmail.com",
      port: 465,
      secure: true,
      auth: { user, pass },
    });
    await transporter.sendMail({ from: { name: fromName, address: user }, to, subject, text });
    return true;
  } catch (err) {
    // err 全体には SMTP のやりとりが含まれ得るため、理由の要約だけを出す(パスワードは出さない)
    const e = err as { name?: string; message?: string; code?: string; responseCode?: number };
    console.error("[mail] Gmail での送信に失敗", {
      subject,
      name: e?.name,
      code: e?.code,
      responseCode: e?.responseCode,
      message: e?.message,
    });
    return false;
  }
}

// Resend SDK は送信失敗時に throw せず { error } を返すため、戻り値を確認する。
async function sendViaResend(to: string, subject: string, text: string): Promise<boolean> {
  const apiKey = process.env.RESEND_API_KEY;
  const from = process.env.RESEND_FROM_EMAIL;
  if (!apiKey || !from) {
    console.error(
      "[mail] GMAIL_USER / GMAIL_APP_PASSWORD も RESEND_API_KEY / RESEND_FROM_EMAIL も未設定のため送信しません"
    );
    return false;
  }

  try {
    const resend = new Resend(apiKey);
    const { error } = await resend.emails.send({ from, to, subject, text });
    if (error) {
      console.error("[mail] Resend での送信に失敗", { subject, name: error.name, message: error.message });
      return false;
    }
    return true;
  } catch (err) {
    console.error("[mail] Resend での送信中に例外", { subject, err });
    return false;
  }
}

export async function sendRejectionEmail(
  to: string,
  applicantName: string,
  reasonValue: string
): Promise<boolean> {
  return sendMail(to, "【学内サイネージ】掲示申請の結果について", [
    `${applicantName} 様`,
    "",
    "学内デジタルサイネージへの掲示申請について、学生会にて内容を確認いたしました。",
    "誠に申し訳ございませんが、今回は掲載を見送らせていただきます。",
    "",
    `見送りの理由: ${rejectionReasonLabel(reasonValue)}`,
    "",
    "ご不明な点があれば学生会までご連絡ください。",
  ]);
}

// 承認時のお知らせ。表示枠に空きがあれば掲示開始、満枠なら待機中であることを伝える。
export async function sendApprovalEmail(
  to: string,
  applicantName: string,
  approval:
    | { status: "displaying"; requestedDisplayDays: number; endsAt: Date }
    | { status: "queued"; requestedDisplayDays: number }
): Promise<boolean> {
  const body =
    approval.status === "displaying"
      ? [
          "申請いただいた内容を承認し、本日から学内サイネージでの掲示を開始しました。",
          "",
          `掲載期間: ${approval.requestedDisplayDays}日間(${formatDate(approval.endsAt)} ごろまで)`,
          "期間が過ぎると自動的に掲示を終了します。",
        ]
      : [
          "申請いただいた内容を承認しました。",
          "現在、同時に掲示できる枠がすべて埋まっているため、待機中です。",
          "枠が空き次第、順番に掲示を開始します。",
          "",
          `掲載期間: 掲示開始日から${approval.requestedDisplayDays}日間`,
        ];

  return sendMail(to, "【学内サイネージ】掲示申請が承認されました", [
    `${applicantName} 様`,
    "",
    "学内デジタルサイネージへの掲示申請について、学生会にて内容を確認いたしました。",
    ...body,
    "",
    "ご不明な点があれば学生会までご連絡ください。",
  ]);
}
