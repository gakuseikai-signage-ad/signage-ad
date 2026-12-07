"use client";

import { useEffect, useRef, useState } from "react";

interface DisplayItem {
  id: string;
  videoUrl: string;
  order: number | null;
  mediaType: "video" | "image";
  durationSeconds: number;
}

const DISPLAY_API = "/api/display/applications";
const POLL_INTERVAL_MS = 60_000;
const FETCH_TIMEOUT_MS = 15_000;
const DAILY_RELOAD_HOUR = 8; // 消灯明け(8時点灯)のタイミングで再読み込みし、コード更新を反映する
const LAST_RELOAD_DATE_KEY = "display-last-reload-date";
const TIME_ZONE = "Asia/Tokyo";
// 動画が終わらない・止まったときの見張り。尺(上限で頭打ち)にこの秒数を足した時点で次へ進める
const VIDEO_WATCHDOG_GRACE_SECONDS = 8;

// ラズパイの OS のタイムゾーン設定に依存せず、日本時間の日付と時を得る
function nowInTokyo() {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date());
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  return { dateKey: `${get("year")}-${get("month")}-${get("day")}`, hour: Number(get("hour")) };
}

export default function DisplayClient({
  maxVideoDurationSeconds,
}: {
  maxVideoDurationSeconds: number;
}) {
  const [items, setItems] = useState<DisplayItem[]>([]);
  const [orientation, setOrientation] = useState<"landscape" | "portrait">("landscape");
  const [currentIndex, setCurrentIndex] = useState(0);
  // 次へ進むたびに増やす。1件だけのときも要素を作り直して再生し直し、タイマーを張り直すため
  const [playCycle, setPlayCycle] = useState(0);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  // タイマーから最新の件数を読むため。index を 0〜件数-1 に保ち、末尾に追加されたときに再生中の項目が変わらないようにする
  const itemCountRef = useRef(0);

  useEffect(() => {
    let cancelled = false;

    async function fetchItems() {
      try {
        const res = await fetch(DISPLAY_API, {
          cache: "no-store",
          signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        });
        // エラー応答のときは今のリストで再生を続ける(空にして画面を消さない)
        if (!res.ok) return;
        const body = await res.json();
        if (!cancelled && Array.isArray(body.items)) {
          itemCountRef.current = body.items.length;
          setItems(body.items);
          setOrientation(body.orientation === "portrait" ? "portrait" : "landscape");
        }
      } catch {
        // ネットワーク不調時は次回ポーリングまで現状のリストで再生を継続
      }
    }

    fetchItems();
    const interval = setInterval(fetchItems, POLL_INTERVAL_MS);
    return () => {
      cancelled = true;
      clearInterval(interval);
    };
  }, []);

  useEffect(() => {
    // キオスクのブラウザは起動時に読み込んだJSを使い続けるため、デプロイした修正が
    // 反映されない。消灯明けの毎朝1回リロードして最新のコードを取り込む。
    // ネットワークが落ちているときにリロードするとエラー画面のまま止まるため、
    // 表示APIに届くことを確かめてからリロードする(届かなければ8時台のうちに再挑戦)。
    let checking = false;

    async function checkDailyReload() {
      const { dateKey, hour } = nowInTokyo();
      if (hour !== DAILY_RELOAD_HOUR || checking) return;
      if (sessionStorage.getItem(LAST_RELOAD_DATE_KEY) === dateKey) return;

      checking = true;
      try {
        const res = await fetch(DISPLAY_API, {
          cache: "no-store",
          signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        });
        if (res.ok) {
          sessionStorage.setItem(LAST_RELOAD_DATE_KEY, dateKey);
          location.reload();
        }
      } catch {
        // 届かなければ次の確認(1分後)で再挑戦
      } finally {
        checking = false;
      }
    }

    checkDailyReload();
    const interval = setInterval(checkDailyReload, POLL_INTERVAL_MS);
    return () => clearInterval(interval);
  }, []);

  const safeIndex = items.length === 0 ? 0 : currentIndex % items.length;
  const current = items[safeIndex];

  function advance() {
    setCurrentIndex((prev) => {
      const count = itemCountRef.current;
      return count === 0 ? 0 : (prev + 1) % count;
    });
    setPlayCycle((prev) => prev + 1);
  }

  // ポーリングで items が更新されても、表示中の項目が変わらなければタイマーをリセットしない
  useEffect(() => {
    if (!current) return;

    if (current.mediaType === "video") {
      videoRef.current?.play().catch(() => {});
      // 申告尺の偽装や再生の詰まりに備え、尺(上限で頭打ち)+猶予で強制的に次へ
      const declared = Number(current.durationSeconds);
      const seconds =
        Number.isFinite(declared) && declared > 0
          ? Math.min(declared, maxVideoDurationSeconds)
          : maxVideoDurationSeconds;
      const watchdog = setTimeout(advance, (seconds + VIDEO_WATCHDOG_GRACE_SECONDS) * 1000);
      return () => clearTimeout(watchdog);
    }

    const timer = setTimeout(advance, current.durationSeconds * 1000);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [safeIndex, current?.id, playCycle]);

  if (!current) {
    return (
      <div className="flex h-screen w-screen items-center justify-center bg-black text-white">
        <p>掲示中のコンテンツはありません</p>
      </div>
    );
  }

  const mediaClassName =
    orientation === "portrait"
      ? "absolute left-1/2 top-1/2 h-[100vw] w-[100vh] -translate-x-1/2 -translate-y-1/2 rotate-90 object-contain"
      : "h-full w-full object-contain";

  return (
    <div className="relative h-screen w-screen overflow-hidden bg-black">
      {current.mediaType === "image" ? (
        <img key={current.id} src={current.videoUrl} alt="" className={mediaClassName} />
      ) : (
        <video
          key={`${current.id}-${playCycle}`}
          ref={videoRef}
          src={current.videoUrl}
          autoPlay
          muted
          playsInline
          onEnded={advance}
          onError={advance}
          onStalled={advance}
          className={mediaClassName}
        />
      )}
    </div>
  );
}
