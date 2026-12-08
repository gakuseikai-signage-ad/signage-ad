import { AUTO_APPROVAL_INTRO, CONTACT_SUBJECT, ContactInfo, buildContactMessage } from "@/lib/contactNotice";
import { formatDate } from "@/lib/expiry";

// 申請者へ送る審査結果メールの種類。auto_approved は将来の自動承認(AI 判定)用。冒頭の1文だけ変え、AI の判定理由は載せない
export type NotifyKind = "approved" | "rejected" | "auto_approved";

type NotifyBase = {
  applicationId: string;
  to: string;
  applicantName: string;
  requestedDisplayDays: number;
};

// 承認時の掲示状態。表示を始めたなら終了予定日、枠が埋まっていれば待機中
export type ApprovalPlacement = { status: "displaying"; endsAt: Date } | { status: "queued" };

export type NotifyInput = NotifyBase &
  (
    | ({ kind: "approved" | "auto_approved" } & ApprovalPlacement)
    | { kind: "rejected"; reason: string } // reason は担当者が書いた自由記述。本文にそのまま載せる
  );

// 入力から、管理画面の手動連絡用と同じ形の ContactInfo を作る
export function toContactInfo(input: NotifyInput): ContactInfo {
  const base = {
    applicantName: input.applicantName,
    applicantEmail: input.to,
    requestedDisplayDays: input.requestedDisplayDays,
  };
  if (input.kind === "rejected") {
    return { ...base, result: "rejected", rejectionReason: input.reason };
  }
  if (input.status === "displaying") {
    return { ...base, result: "displaying", endsAt: formatDate(input.endsAt) };
  }
  return { ...base, result: "queued" };
}

// 件名と本文(プレーンテキスト)。nodemailer や Supabase に依存させず、単体で確かめられるようにしておく
export function buildNotificationMessage(input: NotifyInput): { subject: string; body: string } {
  const contact = toContactInfo(input);
  const intro = input.kind === "auto_approved" ? AUTO_APPROVAL_INTRO : undefined;
  return { subject: CONTACT_SUBJECT[contact.result], body: buildContactMessage(contact, intro) };
}
