// 承認・却下の結果は自動メールで送らず、学生会の担当者が手で申請者に連絡する。
// 承認・却下 API はこの形で連絡に要る情報を返し、管理画面が宛先と文面案を表示する。
export type ContactInfo = {
  applicantName: string;
  applicantEmail: string;
  requestedDisplayDays: number;
} & (
  | { result: "displaying"; endsAt: string } // endsAt は表示用の日付文字列(日本時間)
  | { result: "queued" }
  | { result: "rejected"; rejectionReason: string } // rejectionReason は理由の表示文
);

export const CONTACT_SUBJECT: Record<ContactInfo["result"], string> = {
  displaying: "【学内サイネージ】掲示申請が承認されました",
  queued: "【学内サイネージ】掲示申請が承認されました",
  rejected: "【学内サイネージ】掲示申請の結果について",
};

export const CONTACT_RESULT_LABEL: Record<ContactInfo["result"], string> = {
  displaying: "承認(掲示開始)",
  queued: "承認(待機中)",
  rejected: "却下",
};

// 申請者へ送る文面案(件名は含めない)
export function buildContactMessage(info: ContactInfo): string {
  let body: string[];
  if (info.result === "displaying") {
    body = [
      "申請いただいた内容を承認し、本日から学内サイネージでの掲示を開始しました。",
      "",
      `掲載期間: ${info.requestedDisplayDays}日間(${info.endsAt} ごろまで)`,
      "期間が過ぎると自動的に掲示を終了します。",
    ];
  } else if (info.result === "queued") {
    body = [
      "申請いただいた内容を承認しました。",
      "現在、同時に掲示できる枠がすべて埋まっているため、待機中です。",
      "枠が空き次第、順番に掲示を開始します。",
      "",
      `掲載期間: 掲示開始日から${info.requestedDisplayDays}日間`,
    ];
  } else {
    body = [
      "誠に申し訳ございませんが、今回は掲載を見送らせていただきます。",
      "",
      `見送りの理由: ${info.rejectionReason}`,
    ];
  }
  return [
    `${info.applicantName} 様`,
    "",
    "学内デジタルサイネージへの掲示申請について、学生会にて内容を確認いたしました。",
    ...body,
    "",
    "ご不明な点があれば学生会までご連絡ください。",
  ].join("\n");
}

// API の応答から ContactInfo を取り出す。形が合わなければ null
export function parseContactInfo(value: unknown): ContactInfo | null {
  if (!value || typeof value !== "object") return null;
  const v = value as Record<string, unknown>;
  if (
    typeof v.applicantName !== "string" ||
    typeof v.applicantEmail !== "string" ||
    typeof v.requestedDisplayDays !== "number"
  ) {
    return null;
  }
  const base = {
    applicantName: v.applicantName,
    applicantEmail: v.applicantEmail,
    requestedDisplayDays: v.requestedDisplayDays,
  };
  if (v.result === "displaying" && typeof v.endsAt === "string") {
    return { ...base, result: "displaying", endsAt: v.endsAt };
  }
  if (v.result === "queued") return { ...base, result: "queued" };
  if (v.result === "rejected" && typeof v.rejectionReason === "string") {
    return { ...base, result: "rejected", rejectionReason: v.rejectionReason };
  }
  return null;
}
