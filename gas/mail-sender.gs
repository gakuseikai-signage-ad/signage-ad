/**
 * 学生会サイネージ: メール送信用 Google Apps Script(ウェブアプリ)
 *
 * サイネージのサーバー(src/lib/mail.ts)から JSON を POST で受け取り、
 * このスクリプトを置いた Google アカウントの Gmail(MailApp)で申請者へメールを送る。
 * 学生会アカウントは2段階認証ができずアプリパスワードを作れないため、この方式を使う。
 *
 * ■ 設置手順(学生会の Google アカウントで行う)
 *  1. https://script.google.com で「新しいプロジェクト」を作る
 *  2. 既定の Code.gs の中身を消し、このファイルの内容をすべて貼って保存する
 *  3. 左の歯車「プロジェクトの設定」→ 下の「スクリプト プロパティ」で追加する
 *       MAIL_SECRET    : サイネージ側の GAS_MAIL_SECRET と同じ値(十分長いランダム文字列)
 *                        例: node -e "console.log(crypto.randomUUID()+crypto.randomUUID())"
 *       MAIL_FROM_NAME : 差出人の表示名(任意。既定「学生会サイネージ」)
 *  4. 右上「デプロイ」→「新しいデプロイ」→ 種類の選択で「ウェブアプリ」
 *       実行ユーザー: 自分 / アクセスできるユーザー: 全員
 *  5. 「デプロイ」を押し、初回はアクセスの承認(権限の許可)を行う
 *     (「このアプリは Google で確認されていません」と出たら「詳細」→「(安全ではないページ)に移動」)
 *  6. 表示されたウェブアプリの URL(https://script.google.com/macros/s/.../exec)を控え、
 *     サイネージ側の環境変数 GAS_MAIL_URL に設定する
 *
 * ■ コードを直したとき
 *  「デプロイ」→「デプロイを管理」→ 鉛筆 → バージョン「新バージョン」で更新すると URL は変わらない。
 *  「新しいデプロイ」を作り直すと URL が変わるので GAS_MAIL_URL も直す。
 *
 * ■ 送信上限
 *  個人の Gmail アカウントの MailApp は1日あたりの送信数に上限がある(目安 100通/日)。
 *  応答の remainingQuota で残りを返す。
 *
 * 秘密(MAIL_SECRET)・宛先・本文はログに出さない。
 */

var MAX_SUBJECT_LENGTH = 200;
var MAX_TEXT_LENGTH = 10000;
var DEFAULT_FROM_NAME = '学生会サイネージ';

function doPost(e) {
  try {
    var props = PropertiesService.getScriptProperties();
    var expectedSecret = props.getProperty('MAIL_SECRET');
    if (!expectedSecret) {
      return jsonResponse_({ ok: false, error: 'not_configured' });
    }

    var body;
    try {
      body = JSON.parse((e && e.postData && e.postData.contents) || '');
    } catch (parseErr) {
      return jsonResponse_({ ok: false, error: 'invalid_json' });
    }
    if (!body || typeof body !== 'object') {
      return jsonResponse_({ ok: false, error: 'invalid_json' });
    }

    if (typeof body.secret !== 'string' || !secretEquals_(body.secret, expectedSecret)) {
      return jsonResponse_({ ok: false, error: 'unauthorized' });
    }

    var to = typeof body.to === 'string' ? body.to.trim() : '';
    var subject = typeof body.subject === 'string' ? body.subject : '';
    var text = typeof body.text === 'string' ? body.text : '';

    if (!isValidEmail_(to)) {
      return jsonResponse_({ ok: false, error: 'invalid_to' });
    }
    if (!subject || subject.length > MAX_SUBJECT_LENGTH || /[\r\n]/.test(subject)) {
      return jsonResponse_({ ok: false, error: 'invalid_subject' });
    }
    if (!text || text.length > MAX_TEXT_LENGTH) {
      return jsonResponse_({ ok: false, error: 'invalid_text' });
    }

    if (MailApp.getRemainingDailyQuota() < 1) {
      return jsonResponse_({ ok: false, error: 'quota_exceeded', remainingQuota: 0 });
    }

    MailApp.sendEmail({
      to: to,
      subject: subject,
      body: text,
      name: props.getProperty('MAIL_FROM_NAME') || DEFAULT_FROM_NAME,
    });

    return jsonResponse_({ ok: true, remainingQuota: MailApp.getRemainingDailyQuota() });
  } catch (err) {
    // 例外メッセージには宛先などが含まれ得るため、種類だけをログと応答に出す
    console.error('mail-sender: 送信に失敗 (' + ((err && err.name) || 'Error') + ')');
    return jsonResponse_({ ok: false, error: 'send_failed' });
  }
}

// GET では何もしない(ブラウザで URL を開いても送信されない)
function doGet() {
  return jsonResponse_({ ok: false, error: 'method_not_allowed' });
}

function jsonResponse_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

// 1件のメールアドレスとしての簡易検証(カンマ・空白・山括弧などで複数宛先にされるのを防ぐ)
function isValidEmail_(s) {
  return s.length > 0 && s.length <= 254 && /^[^\s@,;<>"()]+@[^\s@,;<>"()]+\.[^\s@,;<>"()]+$/.test(s);
}

// 定数時間比較: 両方を SHA-256 に通して長さをそろえ、全バイトの差を OR で集める
function secretEquals_(a, b) {
  var da = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, a, Utilities.Charset.UTF_8);
  var db = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, b, Utilities.Charset.UTF_8);
  var diff = 0;
  for (var i = 0; i < da.length; i++) {
    diff |= da[i] ^ db[i];
  }
  return diff === 0;
}
