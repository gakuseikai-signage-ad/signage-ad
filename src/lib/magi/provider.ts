import { AI_TIMEOUT_MS, magiProviderName } from "./config";

// AIの呼び出し口。gemini は Gemini API(REST)を fetch で呼ぶ。fake は通信せず決まった答えを返す。
// 送るのは隠したあとの画像とプロンプトだけ(申請者の氏名・メールアドレスは渡さない)

export type AiReviewerId = "A" | "B" | "C";

export interface MagiProviderRequest {
  reviewer: AiReviewerId;
  model: string;
  prompt: string;
  schema: object;
  // 隠したあとの JPEG
  images: Buffer[];
  // この呼び出しの時間の上限(ミリ秒)。無ければ AI_TIMEOUT_MS
  timeoutMs?: number;
}

export interface MagiProvider {
  name: string;
  // 返事の JSON 文字列を返す。失敗(429・時間切れ・ブロックなど)は例外にする
  generate(req: MagiProviderRequest): Promise<string>;
}

export class MagiProviderError extends Error {
  constructor(
    message: string,
    readonly status?: number
  ) {
    super(message);
    this.name = "MagiProviderError";
  }
}

const GEMINI_ENDPOINT = "https://generativelanguage.googleapis.com/v1beta/models";

export function createGeminiProvider(apiKey: string): MagiProvider {
  return {
    name: "gemini",
    async generate({ model, prompt, schema, images, timeoutMs }) {
      const body = {
        contents: [
          {
            role: "user",
            parts: [
              { text: prompt },
              ...images.map((img) => ({
                inlineData: { mimeType: "image/jpeg", data: img.toString("base64") },
              })),
            ],
          },
        ],
        generationConfig: {
          temperature: 0,
          responseMimeType: "application/json",
          responseSchema: schema,
        },
      };
      let res: Response;
      try {
        // キーは URL に載せずヘッダーで送る(URL は記録に残りやすいため)
        res = await fetch(`${GEMINI_ENDPOINT}/${encodeURIComponent(model)}:generateContent`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(Math.max(1, Math.min(AI_TIMEOUT_MS, timeoutMs ?? AI_TIMEOUT_MS))),
        });
      } catch (err) {
        const timeout = err instanceof Error && err.name === "TimeoutError";
        throw new MagiProviderError(timeout ? "時間切れ" : `通信に失敗: ${String(err)}`);
      }
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        throw new MagiProviderError(`HTTP ${res.status}: ${text.slice(0, 300)}`, res.status);
      }
      const json = (await res.json().catch(() => null)) as GeminiResponse | null;
      if (!json) throw new MagiProviderError("返事が JSON ではありません");
      if (json.promptFeedback?.blockReason) {
        throw new MagiProviderError(`ブロックされました: ${json.promptFeedback.blockReason}`);
      }
      const cand = json.candidates?.[0];
      if (!cand) throw new MagiProviderError("返事に候補がありません");
      if (cand.finishReason && cand.finishReason !== "STOP") {
        throw new MagiProviderError(`途中で終わりました: ${cand.finishReason}`);
      }
      const text = (cand.content?.parts ?? []).map((p) => p.text ?? "").join("");
      if (!text) throw new MagiProviderError("返事が空です");
      return text;
    },
  };
}

interface GeminiResponse {
  candidates?: {
    content?: { parts?: { text?: string }[] };
    finishReason?: string;
  }[];
  promptFeedback?: { blockReason?: string };
}

// 通信しない決まった答え。A・B は「問題なし」、C は「何もなし」
export function createFakeProvider(): MagiProvider {
  return {
    name: "fake",
    async generate({ reviewer }) {
      if (reviewer === "C") {
        return JSON.stringify({ instruction: false, phone: false, address: false, urls: [], qr: false });
      }
      return JSON.stringify({ verdict: "問題なし", rules: [], reason: "fake の決まった答え" });
    },
  };
}

// 環境変数 MAGI_PROVIDER に従って呼び出し口を作る。gemini でキーが無ければ null(呼ばずに要確認)
export function createProviderFromEnv(): MagiProvider | null {
  if (magiProviderName() === "fake") return createFakeProvider();
  const key = process.env.GEMINI_API_KEY?.trim();
  return key ? createGeminiProvider(key) : null;
}
