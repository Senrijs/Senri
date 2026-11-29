// createChaos() の fetch がターミナルに出す文言。en を元にして、ja は同じキーを必ず持つ
// chaos() だけを使うアプリに入らないように、src/chaos-messages.ts とは分けてある
import type { Lang } from "./lang.ts";

const en = {
    fetchAll: "fetch (every call):",
    fetchTo: "fetch to {target}:",
    fetchToFn: "fetch to the hosts that the match function picks:",
    fetchLatency: "latency: {rate} of calls, {ms}",
    fetchErrors: "errors: {rate} of calls, status {status} (not sent)",
    fetchFails: "connection failures: {rate} of calls (not sent)",
    fetchCuts: "cut bodies: {rate} of calls, after {after}",
    fetchCutHalf: "half of Content-Length (or the first chunk)",
    fetchBytes: "{bytes} bytes",
    fetchFirstChunk: "the first chunk",
    fetchNothing: "left alone",
    fetchHeader: "X-Senri-Chaos header on a fetch: latency=<ms>, status=<400-599>, fail, cut[=<bytes>], none (removed before sending)",
    fetchDelayed: "delayed fetch {req} by {ms} ms",
    fetchResponded: "responded {status} to fetch {req} without sending it",
    fetchFailed: "failed the connection of fetch {req}",
    fetchDelayedResponded: "delayed fetch {req} by {ms} ms, then responded {status} without sending it",
    fetchDelayedFailed: "delayed fetch {req} by {ms} ms, then failed the connection",
    fetchCut: "cut off the body of fetch {req} after {after}",
    fetchDelayedCut: "delayed fetch {req} by {ms} ms, then cut off the body after {after}",
    fetchNotCut: "the body of fetch {req} ended at {bytes} bytes, before the cut, so it was not cut",
};

/** A key of the messages of the `fetch` of `createChaos()`. */
export type ChaosFetchMessageKey = keyof typeof en;

const ja: Record<ChaosFetchMessageKey, string> = {
    fetchAll: "fetch(すべての呼び出し):",
    fetchTo: "{target} への fetch:",
    fetchToFn: "match の関数が選んだホストへの fetch:",
    fetchLatency: "遅延: 呼び出しの {rate} に {ms}",
    fetchErrors: "エラー: 呼び出しの {rate} に状態コード {status}(送らない)",
    fetchFails: "接続の失敗: 呼び出しの {rate}(送らない)",
    fetchCuts: "本文を切る: 呼び出しの {rate} で、{after}のあと",
    fetchCutHalf: "Content-Length の半分(なければ最初のかたまり)",
    fetchBytes: "{bytes} バイト",
    fetchFirstChunk: "最初のかたまり",
    fetchNothing: "壊さない",
    fetchHeader: "fetch の X-Senri-Chaos ヘッダー: latency=<ミリ秒>、status=<400〜599>、fail、cut[=<バイト数>]、none(送る前に外します)",
    fetchDelayed: "fetch {req} に {ms}ms の遅延を入れた",
    fetchResponded: "fetch {req} を送らずに、{status} を返した",
    fetchFailed: "fetch {req} の接続を失敗させた",
    fetchDelayedResponded: "fetch {req} に {ms}ms の遅延を入れてから、送らずに {status} を返した",
    fetchDelayedFailed: "fetch {req} に {ms}ms の遅延を入れてから、接続を失敗させた",
    fetchCut: "fetch {req} の本文を、{after}のあとで切った",
    fetchDelayedCut: "fetch {req} に {ms}ms の遅延を入れてから、本文を{after}のあとで切った",
    fetchNotCut: "fetch {req} の本文は、切る前の {bytes} バイトで終わったので、切らなかった",
};

export const CHAOS_FETCH_MESSAGES: Record<Lang, Record<ChaosFetchMessageKey, string>> = { en, ja };
