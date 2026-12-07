import { Resend } from "resend";
import { rejectionReasonLabel } from "@/lib/rejectionReasons";
import { formatDate } from "@/lib/expiry";

// Resend SDK は送信失敗時に throw せず { error } を返すため、戻り値を確認する。
// 戻り値は送信できたかどうか。失敗しても呼び出し側の承認・却下処理は成功させる。
async function sendMail(to: string, subject: string, lines: string[]): Promise<boolean> {
  const apiKey = process.env.RESEND_API_KEY;
  const from = process.env.RESEND_FROM_EMAIL;
  if (!apiKey || !from) {
    console.error("[mail] RESEND_API_KEY または RESEND_FROM_EMAIL が未設定のため送信しません");
    return false;
  }

  try {
    const resend = new Resend(apiKey);
    const { error } = await resend.emails.send({ from, to, subject, text: lines.join("\n") });
    if (error) {
      console.error("[mail] 送信に失敗", { subject, name: error.name, message: error.message });
      return false;
    }
    return true;
  } catch (err) {
    console.error("[mail] 送信中に例外", { subject, err });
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
