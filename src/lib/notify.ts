import nodemailer from "nodemailer";
import { createServiceRoleClient } from "@/lib/supabase/server";
import { NotifyInput, NotifyKind, buildNotificationMessage } from "@/lib/notifyMessage";

// 申請者への審査結果メール(サーバー側専用。nodemailer は Node.js ランタイムが要る)。
// リクエストやセッションに依存させない(将来の自動承認ジョブからも呼べるように)。
// 送信は学生会の Gmail から SMTP(アプリパスワード)で行う。
// 送信の試みはすべて notification_logs に記録する。どの関数も例外を投げない。

export type { NotifyInput, NotifyKind } from "@/lib/notifyMessage";

type SupabaseServiceClient = ReturnType<typeof createServiceRoleClient>;

// held: 却下メールの送信を停止している間、送らずに記録だけ残した状態(あとで送る・破棄する)
export type NotifyStatus = "sent" | "failed" | "skipped" | "held";
// uncertain: SMTP の応答コードが無いまま失敗した(接続切れ・時間切れ)。Gmail 側では受け付けて届いている可能性がある
export type NotifyResult = { status: NotifyStatus; error?: string; uncertain?: boolean };

type SendResult = {
  status: "sent" | "failed" | "skipped";
  error?: string;
  messageId?: string;
  uncertain?: boolean;
};

const SMTP_TIMEOUT_MS = 10_000;
// 接続と最初の応答(greeting)の待ち時間。2つの合計(12秒)が下の SEND_CAP_MS より短くなるようにする
// (接続できなかったことを、時間切れ「不明」ではなく確実な失敗として受け取るため)
const SMTP_CONNECT_TIMEOUT_MS = 6_000;
// 1通の送信全体(接続〜応答)の上限。nodemailer の各タイムアウトは段階ごとなので、合計はここで抑える
const SEND_CAP_MS = 15_000;
const SEND_TIMEOUT_ERROR = "timeout";
// 管理画面に返すエラー文の上限(SMTP の応答全文は返さない)
const MAX_ERROR_LENGTH = 200;

function shorten(text: string): string {
  return text.length > MAX_ERROR_LENGTH ? `${text.slice(0, MAX_ERROR_LENGTH)}…` : text;
}

function getGmailConfig() {
  const user = process.env.GMAIL_USER?.trim();
  // アプリパスワードは「abcd efgh ijkl mnop」のように空白入りで貼られることがあるため除去する
  const pass = process.env.GMAIL_APP_PASSWORD?.replace(/\s+/g, "");
  if (!user || !pass) return null;
  const fromName = process.env.MAIL_FROM_NAME?.trim() || "学生会サイネージ";
  return { user, pass, fromName };
}

// 送信する宛先の形。申請フォームの検査(src/lib/uploads.ts)より狭く、ASCII の一般的な形だけにする。
// nodemailer の宛先解析には、コメント・引用符・IDN を使って別の宛先へ届かせられる問題が過去に報告されている。
// 使っている 10 系で直っていても解析に頼らないよう、それらの記号を含む宛先は送らずに手動連絡へ回す
const SAFE_RECIPIENT_PATTERN = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}$/;

const UNSAFE_RECIPIENT_ERROR = "宛先のメールアドレスが自動送信に対応していない形です";

function isSafeRecipient(to: string): boolean {
  return to.length <= 254 && SAFE_RECIPIENT_PATTERN.test(to);
}

type GmailConfig = NonNullable<ReturnType<typeof getGmailConfig>>;

// 接続を1本だけ使い回す送信口。まとめて送るときは1回の処理でこれを1つ作って使い回し、最後に close() する
function createGmailTransport(config: GmailConfig) {
  return nodemailer.createTransport({
    pool: true,
    maxConnections: 1,
    // 送信中に接続が閉じたとき、ライブラリが自動で送り直すと二重送信になり得るため、送り直さない
    maxRequeues: 0,
    host: "smtp.gmail.com",
    port: 465,
    secure: true,
    auth: { user: config.user, pass: config.pass },
    connectionTimeout: SMTP_CONNECT_TIMEOUT_MS,
    greetingTimeout: SMTP_CONNECT_TIMEOUT_MS,
    socketTimeout: SMTP_TIMEOUT_MS,
  });
}

type GmailTransport = ReturnType<typeof createGmailTransport>;

// 1通送る。SEND_CAP_MS を超えたら待つのをやめ、送信口を閉じて「届いたか不明」の失敗として返す
// (この場合、呼び出し側はその送信口をもう使わないこと)
async function sendWithTransport(
  transporter: GmailTransport,
  config: GmailConfig,
  to: string,
  subject: string,
  text: string
): Promise<SendResult> {
  if (!isSafeRecipient(to)) {
    return { status: "failed", error: UNSAFE_RECIPIENT_ERROR };
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const sending = transporter
      .sendMail({ from: { name: config.fromName, address: config.user }, to, subject, text })
      .then((info) => ({ timedOut: false as const, info }));
    // 時間切れで負けた側があとで失敗しても、未処理の例外にしない(結果は下の race で扱う)
    sending.catch(() => {});
    const timeout = new Promise<{ timedOut: true }>((resolve) => {
      timer = setTimeout(() => resolve({ timedOut: true }), SEND_CAP_MS);
    });
    const outcome = await Promise.race([sending, timeout]);
    if (outcome.timedOut) {
      console.error("[notify] Gmail での送信が時間内に終わらなかった", { subject });
      transporter.close();
      return { status: "failed", error: SEND_TIMEOUT_ERROR, uncertain: true };
    }
    return { status: "sent", messageId: outcome.info.messageId };
  } catch (err) {
    // err 全体には SMTP のやりとりが含まれ得るため、理由の要約だけを扱う(パスワードは出さない)
    const e = err as {
      name?: string;
      message?: string;
      code?: string;
      command?: string;
      responseCode?: number;
      originalCode?: string;
      timeoutType?: string;
    };
    console.error("[notify] Gmail での送信に失敗", {
      subject,
      name: e?.name,
      code: e?.code,
      command: e?.command,
      responseCode: e?.responseCode,
      message: e?.message ? shorten(e.message) : undefined,
    });
    const summary = [e?.code, e?.responseCode].filter((v) => v !== undefined && v !== "").join(" ");
    // 応答コードが無い失敗(接続切れ・時間切れ)は、Gmail が受け付けた後に切れた可能性があるため「不明」とする。
    // nodemailer 10 は段階に関係なくソケットの切断・時間切れの command を "CONN" にするので、command では判定しない。
    // 確実な失敗とするのは、メールを渡す前に止まったと分かるものだけ:
    // 応答コードあり、名前解決・認証の失敗、接続拒否・宛先ホスト不明、接続・挨拶・TLS の段階の時間切れ
    const definite =
      typeof e?.responseCode === "number" ||
      e?.code === "EDNS" ||
      e?.code === "EAUTH" ||
      e?.originalCode === "ECONNREFUSED" ||
      e?.originalCode === "ENOTFOUND" ||
      e?.timeoutType === "CONNECT_TIMEOUT" ||
      e?.timeoutType === "GREETING_TIMEOUT" ||
      e?.timeoutType === "UPGRADE_TIMEOUT" ||
      (e?.command ?? "").startsWith("AUTH");
    const uncertain = !definite;
    return {
      status: "failed",
      error: shorten(`送信に失敗しました${summary ? `(${summary})` : ""}`),
      ...(uncertain ? { uncertain: true } : {}),
    };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// 1通だけ送る(承認・却下の直後)。送信口はその場で作って閉じる
async function sendMail(to: string, subject: string, text: string): Promise<SendResult> {
  const config = getGmailConfig();
  if (!config) {
    return { status: "skipped", error: "メール送信の設定(GMAIL_USER / GMAIL_APP_PASSWORD)がありません" };
  }
  if (!isSafeRecipient(to)) {
    return { status: "failed", error: UNSAFE_RECIPIENT_ERROR };
  }
  const transporter = createGmailTransport(config);
  try {
    return await sendWithTransport(transporter, config, to, subject, text);
  } finally {
    transporter.close();
  }
}

type LogRow = {
  // 申請を消すと null になる(on delete set null)
  application_id: string | null;
  kind: NotifyKind;
  recipient: string;
  status: NotifyStatus;
  error?: string | null;
  message_id?: string | null;
  subject: string;
  body: string;
};

// 記録できたかどうかを返す。失敗してもログに出すだけで、呼び出し側の処理は止めない
async function insertLog(supabase: SupabaseServiceClient, row: LogRow): Promise<boolean> {
  try {
    const { error } = await supabase.from("notification_logs").insert({
      application_id: row.application_id,
      kind: row.kind,
      recipient: row.recipient,
      status: row.status,
      error: row.error ?? null,
      message_id: row.message_id ?? null,
      subject: row.subject,
      body: row.body,
    });
    if (error) {
      console.error("[notify] notification_logs への記録に失敗", row.application_id, error);
      return false;
    }
    return true;
  } catch (err) {
    console.error("[notify] notification_logs への記録中に例外", row.application_id, err);
    return false;
  }
}

// 却下メールを送るかどうか(display_settings.reject_mail_enabled)。
// 読めないとき(列の追加前など)は列の既定値と同じく「送らない」とみなす
export async function isRejectMailEnabled(supabase: SupabaseServiceClient): Promise<boolean> {
  try {
    const { data, error } = await supabase
      .from("display_settings")
      .select("reject_mail_enabled")
      .eq("id", 1)
      .maybeSingle();
    if (error) {
      console.error("[notify] 却下メール設定の取得に失敗", error);
      return false;
    }
    return data?.reject_mail_enabled === true;
  } catch (err) {
    console.error("[notify] 却下メール設定の取得中に例外", err);
    return false;
  }
}

// この宛先への却下メールを保留にするか(送信を止めていて、かつ自動で送れる宛先のとき)。
// 却下の処理はこれで先に決め、ファイルの扱い(保留なら移す・送るなら消す)と notifyApplicant の両方に同じ結果を使う
export async function shouldHoldRejectionMail(
  supabase: SupabaseServiceClient,
  to: string
): Promise<boolean> {
  if (!isSafeRecipient(to)) return false; // 保留しても後で送れないため、すぐ手動連絡へ回す
  return !(await isRejectMailEnabled(supabase));
}

// 審査結果を申請者へメールで知らせる。承認・自動承認は常に送る。
// 却下は reject_mail_enabled が false の間は送らず、件名・本文ごと held として記録する。
// options.holdRejection を渡したときは、設定を読み直さずにその判断(shouldHoldRejectionMail の結果)に従う
export async function notifyApplicant(
  supabase: SupabaseServiceClient,
  input: NotifyInput,
  options?: { holdRejection?: boolean }
): Promise<NotifyResult> {
  try {
    const { subject, body } = buildNotificationMessage(input);
    const base = {
      application_id: input.applicationId,
      kind: input.kind,
      recipient: input.to,
      subject,
      body,
    };

    // 自動では送れない宛先は保留にせず、すぐ手動連絡へ回す(保留しても後で送れないため)
    if (!isSafeRecipient(input.to)) {
      await insertLog(supabase, { ...base, status: "failed", error: UNSAFE_RECIPIENT_ERROR });
      return { status: "failed", error: UNSAFE_RECIPIENT_ERROR };
    }

    const hold =
      input.kind === "rejected" &&
      (options?.holdRejection ?? !(await isRejectMailEnabled(supabase)));
    if (hold) {
      // 保留の記録はメールの唯一の控えなので、残せなかったら手動連絡に回すため failed を返す
      const logged = await insertLog(supabase, { ...base, status: "held" });
      if (!logged) return { status: "failed", error: "保留の記録に失敗しました" };
      return { status: "held" };
    }

    const result = await sendMail(input.to, subject, body);
    await insertLog(supabase, {
      ...base,
      status: result.status,
      error: result.error,
      message_id: result.messageId,
    });
    return {
      status: result.status,
      ...(result.error ? { error: result.error } : {}),
      ...(result.uncertain ? { uncertain: true } : {}),
    };
  } catch (err) {
    console.error("[notify] 通知処理中に例外", input.applicationId, err);
    return { status: "failed", error: "通知処理で予期しないエラーが起きました" };
  }
}

// その申請の保留中の却下メールを破棄する。破棄した行の id を返す(失敗時は null)。
// 申請のファイルは消さない(却下の取り消しで申請を未対応に戻すため)。
// 注意: 「却下の取り消し」(/api/admin/applications/[id]/unreject)は必ずこれを呼ぶこと。今後ほかの取り消し経路を作るときも同じ
// (呼ばないと、取り消した申請者へ却下メールが後から送られ得る。まとめ送信側でも申請の状態を確かめているが、二重の守りとして)
export async function discardHeldRejectionMails(
  supabase: SupabaseServiceClient,
  applicationId: string
): Promise<string[] | null> {
  const rows = await discardHeld(supabase, { applicationId });
  return rows ? rows.map((r) => r.id) : null;
}

// 指定した保留中の却下メール(管理画面に出ていたもの)を破棄する。破棄した件数を返す(失敗時は null)。
// 保留が片付いた申請(却下のまま)は、残していたファイルをここで消す
export async function discardHeldRejectionMailsByIds(
  supabase: SupabaseServiceClient,
  ids: string[]
): Promise<number | null> {
  if (ids.length === 0) return 0;
  const rows = await discardHeld(supabase, { ids });
  if (!rows) return null;
  const applicationIds = new Set(rows.map((r) => r.application_id).filter((v): v is string => Boolean(v)));
  for (const applicationId of applicationIds) {
    await removeFileOfResolvedRejection(supabase, applicationId);
  }
  return rows.length;
}

// 却下メールを保留している間は、却下の取り消しに備えて申請のファイルを残している。
// 保留が片付いた(送った・破棄した)ときにこれを呼び、申請が却下のままで、未処理の保留(送信中を含む)が
// 他に残っていなければファイルを消す。失敗してもログに出すだけ(却下はそのまま)。
// 却下でなくなった申請(取り消しで未対応に戻ったもの等)のファイルは消さない。
// 先に未処理の保留を確かめてから申請の状態を読む(逆順だと、状態を読んだ後に取り消しが割り込み、
// 保留の破棄と未対応への戻しが済んだ申請のファイルを消し得るため)
export async function removeFileOfResolvedRejection(
  supabase: SupabaseServiceClient,
  applicationId: string
): Promise<void> {
  try {
    const { data: open, error: openError } = await supabase
      .from("notification_logs")
      .select("id")
      .eq("application_id", applicationId)
      .eq("status", "held")
      .or("resolved_at.is.null,resolution.eq.sending")
      .limit(1);
    if (openError) {
      console.error("[notify] 却下した申請のファイル削除: 保留の確認に失敗", applicationId, openError);
      return;
    }
    if (open && open.length > 0) return; // まだ片付いていない保留がある

    const { data: application, error: appError } = await supabase
      .from("applications")
      .select("status, video_path")
      .eq("id", applicationId)
      .maybeSingle();
    if (appError) {
      console.error("[notify] 却下した申請のファイル削除: 申請を読めなかった", applicationId, appError);
      return;
    }
    if (!application || application.status !== "rejected" || !application.video_path) return;

    const { error: storageError } = await supabase.storage.from("videos").remove([application.video_path]);
    if (storageError) {
      console.error("[notify] 却下した申請のファイル削除に失敗", application.video_path, storageError);
    }
  } catch (err) {
    console.error("[notify] 却下した申請のファイル削除中に例外", applicationId, err);
  }
}

// 破棄した行(id と application_id)を返す(失敗時は null)
async function discardHeld(
  supabase: SupabaseServiceClient,
  target: { applicationId: string } | { ids: string[] }
): Promise<{ id: string; application_id: string | null }[] | null> {
  try {
    let query = supabase
      .from("notification_logs")
      .update({ resolution: "discarded", resolved_at: new Date().toISOString() })
      .eq("status", "held")
      .is("resolved_at", null);
    query = "ids" in target ? query.in("id", target.ids) : query.eq("application_id", target.applicationId);
    const { data, error } = await query.select("id, application_id");
    if (error) {
      console.error("[notify] 保留メールの破棄に失敗", target, error);
      return null;
    }
    return (data ?? []) as { id: string; application_id: string | null }[];
  } catch (err) {
    console.error("[notify] 保留メールの破棄中に例外", target, err);
    return null;
  }
}

// 送信中(resolution = sending)のまま、この時間を過ぎた行は「送信できたか不明(要確認)」として管理画面に出す。
// まとめ送信の1回の実行時間(最大60秒)より十分長くとる
export const UNCERTAIN_AFTER_MS = 5 * 60_000;

function uncertainCutoffIso(): string {
  return new Date(Date.now() - UNCERTAIN_AFTER_MS).toISOString();
}

export type UncertainHeldMailRow = {
  id: string;
  application_id: string | null;
  recipient: string;
  resolved_at: string | null; // 送信を始めた日時
  applications: { applicant_name?: string } | { applicant_name?: string }[] | null;
};

// 送信を始めたまま終わらなかった(送れたか分からない)保留メールの一覧。失敗時は null
export async function listUncertainHeldMails(
  supabase: SupabaseServiceClient
): Promise<UncertainHeldMailRow[] | null> {
  const { data, error } = await supabase
    .from("notification_logs")
    .select("id, application_id, recipient, resolved_at, applications(applicant_name)")
    .eq("status", "held")
    .eq("resolution", "sending")
    .lt("resolved_at", uncertainCutoffIso())
    .order("resolved_at", { ascending: true });
  if (error) {
    console.error("[notify] 送信不明の保留メールの取得に失敗", error);
    return null;
  }
  return (data ?? []) as UncertainHeldMailRow[];
}

// 送信不明の行を、担当者の判断で破棄する(申請者に届いたことを確認できた、または手動で連絡した場合)。
// まだ送信中かもしれない新しい行には触らない。破棄できたら true
export async function discardUncertainHeldMail(
  supabase: SupabaseServiceClient,
  id: string
): Promise<boolean | null> {
  const { data, error } = await supabase
    .from("notification_logs")
    .update({ resolution: "discarded", resolved_at: new Date().toISOString() })
    .eq("id", id)
    .eq("status", "held")
    .eq("resolution", "sending")
    .lt("resolved_at", uncertainCutoffIso())
    .select("id, application_id");
  if (error) {
    console.error("[notify] 送信不明の保留メールの破棄に失敗", id, error);
    return null;
  }
  const row = data?.[0] as { application_id: string | null } | undefined;
  if (!row) return false;
  // 片付いたので、残していたファイルを消す(申請が却下のままのときだけ)
  if (row.application_id) await removeFileOfResolvedRejection(supabase, row.application_id);
  return true;
}

// 送信不明の行を保留に戻す(このあと sendHeldRejectionMails で送り直す)。戻せたら true
export async function requeueUncertainHeldMail(
  supabase: SupabaseServiceClient,
  id: string
): Promise<boolean | null> {
  const { data, error } = await supabase
    .from("notification_logs")
    .update({ resolution: null, resolved_at: null })
    .eq("id", id)
    .eq("status", "held")
    .eq("resolution", "sending")
    .lt("resolved_at", uncertainCutoffIso())
    .select("id");
  if (error) {
    console.error("[notify] 送信不明の保留メールを保留に戻せなかった", id, error);
    return null;
  }
  return (data?.length ?? 0) > 0;
}

export type HeldSendSummary = {
  sent: number;
  failed: number;
  discarded: number;
  uncertain: number; // 送れたか分からず「要確認」に残した件数
  remaining: number | null; // 指定した行のうち、まだ保留中の件数(数えられなければ null)
  remainingIds: string[]; // 指定した行のうち、まだ保留中の id
  skippedIds: string[]; // 自動では送れない宛先などで保留に戻した id(送り直しても同じ理由で失敗する)
  error?: string;
};

// 1回の呼び出しで扱う上限
export const HELD_SEND_BATCH_SIZE = 10;
// 呼び出しの開始からこの時間を過ぎたら、新しい送信は始めない(1通の上限 SEND_CAP_MS と合わせて maxDuration 60 秒に収める)
const HELD_SEND_TIME_BUDGET_MS = 35_000;

async function listRemainingHeldIds(
  supabase: SupabaseServiceClient,
  ids: string[]
): Promise<string[] | null> {
  const { data, error } = await supabase
    .from("notification_logs")
    .select("id")
    .in("id", ids)
    .eq("status", "held")
    .is("resolved_at", null);
  if (error) {
    console.error("[notify] 保留メールの残りの取得に失敗", error);
    return null;
  }
  return (data ?? []).map((r) => r.id as string);
}

// 指定した保留中の却下メール(管理画面に出ていたもの)を、記録した件名・本文のまま古い順に送る。
// 1件ずつ、先に「送信中(sending)」の印を条件付きで付けてから送り(二重送信防止)、送れたら「送った(sent)」にする。
// 途中で関数が止められた行は sending のまま残り、UNCERTAIN_AFTER_MS 後に管理画面へ「要確認」として出る。
// 送れなかったとき: 応答コードのある失敗なら保留に戻し、応答コードの無い失敗(届いた可能性あり)は sending のまま残す。
// 申請が却下のままでなければ(取り消し・削除等)送らずに破棄する。SMTP での送信に失敗したらそこで止める
// (Gmail 側の障害なら、続けても待ち時間が積み重なるだけのため)。
export async function sendHeldRejectionMails(
  supabase: SupabaseServiceClient,
  ids: string[]
): Promise<HeldSendSummary> {
  const startedAt = Date.now();
  const summary: HeldSendSummary = {
    sent: 0,
    failed: 0,
    discarded: 0,
    uncertain: 0,
    remaining: null,
    remainingIds: [],
    skippedIds: [],
  };
  let transporter: GmailTransport | null = null;

  const finish = async () => {
    if (ids.length === 0) {
      summary.remaining = 0;
      return summary;
    }
    const remainingIds = await listRemainingHeldIds(supabase, ids);
    if (remainingIds) {
      summary.remainingIds = remainingIds;
      summary.remaining = remainingIds.length;
    }
    return summary;
  };

  try {
    if (ids.length === 0) return await finish();
    const config = getGmailConfig();
    if (!config) {
      summary.error = "メール送信の設定(GMAIL_USER / GMAIL_APP_PASSWORD)がありません";
      return await finish();
    }

    const { data: rows, error } = await supabase
      .from("notification_logs")
      .select("id, application_id, recipient, subject, body")
      .in("id", ids)
      .eq("status", "held")
      .is("resolved_at", null)
      .order("created_at", { ascending: true })
      .limit(HELD_SEND_BATCH_SIZE);
    if (error) {
      console.error("[notify] 保留メールの取得に失敗", error);
      summary.error = "保留中のメールを取得できませんでした";
      return summary;
    }

    for (const row of rows ?? []) {
      if (Date.now() - startedAt > HELD_SEND_TIME_BUDGET_MS) break; // 残りは次の呼び出しで送る

      // 他の担当者が同時に送っている行は、ここで取れずに飛ばされる
      const { data: claimed, error: claimError } = await supabase
        .from("notification_logs")
        .update({ resolution: "sending", resolved_at: new Date().toISOString() })
        .eq("id", row.id)
        .eq("status", "held")
        .is("resolved_at", null)
        .select("id, resolved_at");
      if (claimError) {
        console.error("[notify] 保留メールの処理開始に失敗", row.id, claimError);
        summary.error = "保留中のメールを更新できませんでした";
        break;
      }
      // 取ったときの resolved_at を、この呼び出しが持つ印として覚える。
      // 要確認からの送り直し・破棄などで別の操作が同じ行を取り直していたら、以降はその行に触らない
      const claimedAt = (claimed?.[0] as { resolved_at?: string | null } | undefined)?.resolved_at;
      if (!claimedAt) continue;

      // この呼び出しが付けた sending の行だけを動かす(他の操作で既に変わっていたら触らない)
      const markFrom = async (values: { resolution: string | null; resolved_at: string | null }) => {
        const { data: moved, error: moveError } = await supabase
          .from("notification_logs")
          .update(values)
          .eq("id", row.id)
          .eq("resolution", "sending")
          .eq("resolved_at", claimedAt)
          .select("id");
        if (moveError) {
          console.error("[notify] 保留メールの状態の更新に失敗", row.id, values.resolution, moveError);
          return false;
        }
        return (moved?.length ?? 0) > 0;
      };
      const release = () => markFrom({ resolution: null, resolved_at: null });

      // 申請が消えている(application_id が null)、または却下のままでない申請の保留は送らずに破棄する。
      // このときファイルは消さない(却下の取り消しで未対応に戻った申請のファイルは必要)
      let stillRejected = false;
      if (row.application_id) {
        const { data: application, error: appError } = await supabase
          .from("applications")
          .select("status")
          .eq("id", row.application_id)
          .maybeSingle();
        if (appError) {
          console.error("[notify] 申請の状態取得に失敗", row.application_id, appError);
          await release();
          summary.error = "申請の状態を確認できませんでした";
          break;
        }
        stillRejected = application?.status === "rejected";
      }
      if (!stillRejected) {
        const discarded = await markFrom({ resolution: "discarded", resolved_at: new Date().toISOString() });
        if (discarded) summary.discarded++;
        else await release();
        continue;
      }

      if (!row.subject || !row.body || !isSafeRecipient(row.recipient)) {
        // 件名・本文が無い、または自動では送れない宛先の保留(通常は起きない)。
        // 送るたびに同じ理由で失敗するため、保留のまま残して次の行へ進む(破棄は担当者に任せる)
        await release();
        summary.failed++;
        summary.skippedIds.push(row.id);
        continue;
      }

      // 送る直前に、行がまだこの呼び出しの sending のままかを確かめる(他の操作に取られていたら送らない)
      const { data: stillMine, error: checkError } = await supabase
        .from("notification_logs")
        .select("id")
        .eq("id", row.id)
        .eq("resolution", "sending")
        .eq("resolved_at", claimedAt)
        .limit(1);
      if (checkError) {
        console.error("[notify] 送信前の確認に失敗", row.id, checkError);
        await release();
        summary.error = "保留中のメールの状態を確認できませんでした";
        break;
      }
      if (!stillMine || stillMine.length === 0) continue;

      transporter ??= createGmailTransport(config);
      const result = await sendWithTransport(transporter, config, row.recipient, row.subject, row.body);
      await insertLog(supabase, {
        application_id: row.application_id,
        kind: "rejected",
        recipient: row.recipient,
        status: result.status,
        error: result.error,
        message_id: result.messageId,
        subject: row.subject,
        body: row.body,
      });
      if (result.status === "sent") {
        summary.sent++;
        // 印を sent にできなくても送信は済んでいる。sending のまま残り、後で「要確認」に出る(ファイルはそれが片付くまで残す)
        if (await markFrom({ resolution: "sent", resolved_at: new Date().toISOString() })) {
          if (row.application_id) await removeFileOfResolvedRejection(supabase, row.application_id);
        } else {
          summary.error = "送信済みの印を付けられなかった行があります(しばらくすると要確認に出ます)";
        }
        continue;
      }
      summary.failed++;
      if (result.uncertain) {
        // 届いた可能性があるため保留には戻さない(戻すと二重送信になり得る)。担当者の確認に回す
        summary.uncertain++;
        summary.error = `送信できたか分からないメールがあります(${result.error ?? "不明"})。数分後に「要確認」に出ます`;
      } else {
        await release();
        summary.error = result.error ?? "送信に失敗しました";
      }
      break;
    }

    return await finish();
  } catch (err) {
    console.error("[notify] 保留メールの送信中に例外", err);
    summary.error = "保留メールの送信中に予期しないエラーが起きました";
    return summary;
  } finally {
    transporter?.close();
  }
}
