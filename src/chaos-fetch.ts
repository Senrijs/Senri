// createChaos() の fetch を壊す部分。globalThis.fetch は差し替えない: 壊れる fetch を作って、使う側が壊したいところにだけ渡す
// 遅延・外に出さずに返すエラーの状態コード・接続の失敗(TypeError で reject)・本文を途中で切る、の 4 つ
// X-Senri-Chaos ヘッダーで 1 回だけ狙って壊せる。このヘッダーは、カオスがオフでも必ず外してから送る(外に飛んでいかないように)
import { senriError } from "./errors.ts";
import type { Lang } from "./lang.ts";
import { CHAOS_FETCH_MESSAGES, type ChaosFetchMessageKey } from "./chaos-fetch-messages.ts";
import { checkErrors, checkLatency, checkRate, invalid, isMs, isStatus, msText, percent, pick, say, type ChaosOptions, type Started } from "./chaos-core.ts";

/** How {@link createChaos} breaks the calls of its `fetch`. Each `rate` is from 0 to 1. */
export type FetchChaos = {
    /** Delays `rate` of the calls by `ms` milliseconds, or by a random time in `[min, max]`, before sending them. */
    latency?: { rate: number; ms: number | readonly [number, number] };
    /** Answers `rate` of the calls with `status` (400 to 599, or one of them at random), without sending them. */
    errors?: { rate: number; status: number | readonly number[] };
    /** Rejects `rate` of the calls with a `TypeError`, as `fetch` does when it cannot connect. Nothing is sent. */
    fails?: { rate: number };
    /**
     * Cuts the response body off in `rate` of the calls: the body stream errors with a `TypeError` after `after` bytes.
     * Without `after`, it cuts at half of `Content-Length`, or after the first chunk when there is no `Content-Length`.
     */
    cuts?: { rate: number; after?: number };
};

/**
 * A rule of {@link createChaos}'s `fetch`: how to break the calls whose URL matches `match`. The first matching rule is
 * used, and a call that matches no rule is left alone. A rule with nothing to break leaves the matching calls alone.
 */
export type FetchChaosRule = FetchChaos & {
    /** A host name (`"api.example.com"`, or with the port, `"localhost:8080"`), a `RegExp` tested on the host name, or a function. */
    match: string | RegExp | ((url: URL) => boolean);
};

/** Options for {@link createChaos}. */
export type CreateChaosOptions = ChaosOptions & {
    /** How to break the calls of the returned `fetch`: for every call, or as rules matched by host. */
    fetch?: FetchChaos | readonly FetchChaosRule[];
    /** The `fetch` that the returned `fetch` calls. Default: `globalThis.fetch`, looked up at each call (never replaced). */
    baseFetch?: typeof fetch;
};

// 1 回の fetch に何をするか。cut: 何バイトで切るか(null は既定。Content-Length の半分か、最初のかたまりのあと)
type FetchPlan = { latency: number; status: number | null; fail: boolean; cut: number | null | false };

type Rule = {
    match: (url: URL | null) => boolean;
    target: string | null;
    latencyRate: number;
    range: readonly [number, number];
    errorRate: number;
    statuses: number[];
    failRate: number;
    cutRate: number;
    after: number | null;
};

const HEADER = "x-senri-chaos";

export const sayFetch = (lang: Lang, key: ChaosFetchMessageKey, params: Record<string, string | number> = {}) =>
    CHAOS_FETCH_MESSAGES[lang][key].replace(/\{(\w+)\}/g, (_, name: string) => String(params[name]));

function toMatcher(match: unknown, name: string): Pick<Rule, "match" | "target"> {
    if (typeof match === "string" && match !== "") {
        const m = match.toLowerCase();
        return { match: (url) => url !== null && (url.hostname === m || url.host === m), target: JSON.stringify(match) };
    }
    if (match instanceof RegExp) return { match: (url) => url !== null && match.test(url.hostname), target: String(match) };
    if (typeof match === "function") {
        const fn = match as (url: URL) => boolean;
        return { match: (url) => url !== null && fn(url) === true, target: "fn" };
    }
    throw invalid(`${name}.match must be a host name, a RegExp or a function`);
}

function toRule(value: FetchChaos, name: string, matcher: Pick<Rule, "match" | "target">): Rule {
    if (typeof value !== "object" || value === null) throw invalid(`${name} must be an object, such as { fails: { rate: 0.1 } }`);
    const latency = checkLatency(value.latency, `${name}.latency`);
    const errors = checkErrors(value.errors, `${name}.errors`);
    const failRate = checkRate(value.fails, `${name}.fails`);
    const cutRate = checkRate(value.cuts, `${name}.cuts`);
    const after = value.cuts?.after;
    if (after !== undefined && !(typeof after === "number" && Number.isInteger(after) && after >= 0)) throw invalid(`${name}.cuts.after must be a number of bytes (an integer of 0 or more)`);
    return { ...matcher, latencyRate: latency.rate, range: latency.range, errorRate: errors.rate, statuses: errors.statuses, failRate, cutRate, after: after ?? null };
}

// fetch のオプションを確かめて、規則の並びにする
export function normalizeFetch(options: CreateChaosOptions): Rule[] {
    const { fetch, baseFetch } = options;
    if (baseFetch !== undefined && typeof baseFetch !== "function") throw invalid("baseFetch must be a function");
    if (fetch === undefined) return [];
    if (Array.isArray(fetch)) {
        return fetch.map((rule: FetchChaosRule, i) => {
            const name = `fetch[${i}]`;
            if (typeof rule !== "object" || rule === null) throw invalid(`${name} must be an object, such as { match: "api.example.com", fails: { rate: 0.1 } }`);
            return toRule(rule, name, toMatcher(rule.match, name));
        });
    }
    if ("match" in (fetch as object)) throw invalid("fetch.match is for rules: pass an array, such as fetch: [{ match: \"api.example.com\", ... }]");
    return [toRule(fetch as FetchChaos, "fetch", { match: () => true, target: null })];
}

// 起動時の警告で、fetch 側の行
export function fetchLines(lang: Lang, rules: Rule[]): string[] {
    const lines: string[] = [];
    for (const rule of rules) {
        const target = rule.target === null ? sayFetch(lang, "fetchAll") : rule.target === "fn" ? sayFetch(lang, "fetchToFn") : sayFetch(lang, "fetchTo", { target: rule.target });
        lines.push(`  ${target}`);
        const before = lines.length;
        if (rule.latencyRate > 0) lines.push(`    ${sayFetch(lang, "fetchLatency", { rate: percent(rule.latencyRate), ms: msText(rule.range) })}`);
        if (rule.errorRate > 0) lines.push(`    ${sayFetch(lang, "fetchErrors", { rate: percent(rule.errorRate), status: rule.statuses.join(", ") })}`);
        if (rule.failRate > 0) lines.push(`    ${sayFetch(lang, "fetchFails", { rate: percent(rule.failRate) })}`);
        if (rule.cutRate > 0) {
            const after = rule.after === null ? sayFetch(lang, "fetchCutHalf") : sayFetch(lang, "fetchBytes", { bytes: rule.after });
            lines.push(`    ${sayFetch(lang, "fetchCuts", { rate: percent(rule.cutRate), after })}`);
        }
        if (lines.length === before) lines.push(`    ${sayFetch(lang, "fetchNothing")}`);
    }
    return lines;
}

// fetch に付いた X-Senri-Chaos を読む。読めなければ、何が読めなかったかの文字列を返す
// latency=2000 / status=503 / fail / cut / cut=<バイト数> / none。カンマで並べられる(none はひとつだけで)
function parseFetchHeader(value: string): FetchPlan | string {
    const plan: FetchPlan = { latency: 0, status: null, fail: false, cut: false };
    const seen = new Set<string>();
    for (const part of value.split(",").map((p) => p.trim().toLowerCase())) {
        const [key, arg, ...rest] = part.split("=").map((s) => s.trim());
        if (!key || rest.length > 0) return `cannot read "${part}"`;
        if (seen.has(key)) return `"${key}" is given twice`;
        seen.add(key);
        const num = arg !== undefined && /^\d+$/.test(arg) ? Number(arg) : NaN;
        if (key === "none" || key === "fail") {
            if (arg !== undefined) return `"${key}" takes no value`;
            if (key === "fail") plan.fail = true;
        } else if (key === "latency") {
            if (!isMs(num)) return "latency must be milliseconds, such as latency=2000";
            plan.latency = num;
        } else if (key === "status") {
            if (!isStatus(num)) return "status must be from 400 to 599, such as status=503";
            plan.status = num;
        } else if (key === "cut") {
            if (arg !== undefined && !Number.isSafeInteger(num)) return "cut takes a number of bytes, such as cut=100 (or no value)";
            plan.cut = arg === undefined ? null : num;
        } else {
            return `unknown "${key}" (use latency=<ms>, status=<400-599>, fail, cut[=<bytes>] or none)`;
        }
    }
    if (seen.has("none") && seen.size > 1) return `"none" cannot be combined with others`;
    const ends = [plan.fail, plan.status !== null, plan.cut !== false].filter(Boolean).length;
    if (ends > 1) return `only one of "fail", "status" and "cut" can be given`;
    return plan;
}

// ヘッダーに X-Senri-Chaos があるか(ないときは何も作らない。本番でオフのまま通る fetch を重くしないように)
function hasHeader(headers: HeadersInit): boolean {
    if (headers instanceof Headers) return headers.has(HEADER);
    if (Array.isArray(headers)) return headers.some(([name]) => String(name).toLowerCase() === HEADER);
    return Object.keys(headers).some((name) => name.toLowerCase() === HEADER);
}

// X-Senri-Chaos を取り出して、外したものを返す。init.headers があればそれが使われる(Request のヘッダーは無視される)ので、そちらを見る
function takeHeader(input: RequestInfo | URL, init: RequestInit | undefined): { value: string | null; input: RequestInfo | URL; init: RequestInit | undefined } {
    if (init?.headers !== undefined && init.headers !== null) {
        if (!hasHeader(init.headers)) return { value: null, input, init };
        const headers = new Headers(init.headers);
        const value = headers.get(HEADER);
        headers.delete(HEADER);
        return { value, input, init: { ...init, headers } };
    }
    if (input instanceof Request && input.headers.has(HEADER)) {
        const value = input.headers.get(HEADER);
        const headers = new Headers(input.headers);
        headers.delete(HEADER);
        return { value, input: new Request(input, { headers }), init };
    }
    return { value: null, input, init };
}

// ログと match に使う URL(読めなければ null。そのときは規則に当てず、本物の fetch がエラーにする)
function urlOf(input: RequestInfo | URL): URL | null {
    try {
        return input instanceof URL ? input : new URL(input instanceof Request ? input.url : String(input));
    } catch {
        return null;
    }
}

// ログに出す「GET api.example.com/users」(クエリには秘密が入っていることがあるので出さない)
function describe(input: RequestInfo | URL, init: RequestInit | undefined, url: URL | null): string {
    const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    return `${method} ${url ? `${url.host}${url.pathname}` : String(input instanceof Request ? input.url : input)}`;
}

// 待つ。待っているあいだに中止されたら、本物の fetch と同じように中止の理由で reject する
function sleep(ms: number, signal: AbortSignal | null | undefined): Promise<void> {
    return new Promise((resolve, reject) => {
        if (signal?.aborted) return reject(signal.reason);
        const onAbort = () => {
            clearTimeout(timer);
            reject(signal!.reason);
        };
        const timer = setTimeout(() => {
            signal?.removeEventListener("abort", onAbort);
            resolve();
        }, ms);
        signal?.addEventListener("abort", onAbort, { once: true });
    });
}

const cutError = () => senriError("chaos_fetch_cut", new TypeError("terminated (chaos(): the body was cut off on purpose)"));

// 本文を limit バイトまで流してから、ストリームをエラーにする(limit が null なら、最初のかたまりのあと)
// 本文が limit より前に終わったら、切らずに閉じて onShort を呼ぶ
function cutBody(res: Response, limit: number | null, onShort: (bytes: number) => void): Response {
    const reader = res.body!.getReader();
    let sent = 0;
    let room = limit;
    const body = new ReadableStream<Uint8Array>({
        async pull(controller) {
            const { done, value } = await reader.read();
            if (done) {
                onShort(sent);
                controller.close();
                return;
            }
            // もう流しきったあとに、まだ続きがある: ここで切る
            if (room !== null && sent >= room) {
                void reader.cancel().catch(() => {});
                controller.error(cutError());
                return;
            }
            const chunk = room === null ? value : value.subarray(0, room - sent);
            if (chunk.byteLength > 0) controller.enqueue(chunk);
            sent += chunk.byteLength;
            if (room === null) room = sent;
            // かたまりの途中で切った
            if (chunk.byteLength < value.byteLength) {
                void reader.cancel().catch(() => {});
                controller.error(cutError());
            }
        },
        cancel(reason) {
            return reader.cancel(reason);
        },
    });
    return new Response(body, { status: res.status, statusText: res.statusText, headers: res.headers });
}

// 壊れる fetch を作る。enabled が true でないときは started が null で、X-Senri-Chaos を外して base に渡すだけ
export function chaosFetch(rules: Rule[], options: CreateChaosOptions, started: Started | null, random: () => number): typeof fetch {
    const base = options.baseFetch;
    const call = (input: RequestInfo | URL, init?: RequestInit) => (base ?? globalThis.fetch)(input, init);

    // 毎回同じ数だけ引く(規則に当たらなくても、ヘッダーで決めたときも。割合を 1 つ変えても、ほかの壊れ方の順番がずれないように)
    const draw = (rule: Rule | undefined): FetchPlan => {
        const [a, b, c, d, e, f] = [random(), random(), random(), random(), random(), random()];
        if (!rule) return { latency: 0, status: null, fail: false, cut: false };
        const latency = a < rule.latencyRate ? pick(rule.range, b) : 0;
        const fail = e < rule.failRate;
        const status = !fail && c < rule.errorRate ? rule.statuses[Math.floor(d * rule.statuses.length)]! : null;
        const cut = !fail && status === null && f < rule.cutRate ? rule.after : false;
        return { latency, status, fail, cut };
    };

    const broken = async (rawInput: RequestInfo | URL, rawInit?: RequestInit): Promise<Response> => {
        const { value: header, input, init } = takeHeader(rawInput, rawInit);
        if (!started) return call(input, init);
        const { lang, log } = started;

        const url = urlOf(input);
        const drawn = draw(rules.find((rule) => rule.match(url)));
        const plan = header === null ? drawn : parseFetchHeader(header);
        if (typeof plan === "string") throw senriError("chaos_fetch_header", new TypeError(`chaos(): X-Senri-Chaos on a fetch: ${plan}`));
        if (plan.latency === 0 && plan.status === null && !plan.fail && plan.cut === false) return call(input, init);

        const req = describe(input, init, url);
        const line = (key: ChaosFetchMessageKey, params: Record<string, string | number> = {}) =>
            log(`[senri] chaos: ${sayFetch(lang, key, { req, ms: plan.latency, ...params })}${header === null ? "" : say(lang, "byHeader")}`);
        const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);

        // 切るときは、応答が来てから(何バイトで切るかが分かってから)出す
        if (plan.cut === false) {
            const delayed = plan.latency > 0;
            const key = plan.fail ? (delayed ? "fetchDelayedFailed" : "fetchFailed") : plan.status !== null ? (delayed ? "fetchDelayedResponded" : "fetchResponded") : "fetchDelayed";
            line(key, { status: plan.status ?? "" });
        }
        if (plan.latency > 0) await sleep(plan.latency, signal);
        if (plan.fail) throw senriError("chaos_fetch_fail", new TypeError("fetch failed (chaos(): the connection failed on purpose)"));
        if (plan.status !== null) {
            const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
            return new Response(method === "HEAD" ? null : `${plan.status} Injected by chaos() on purpose`, {
                status: plan.status,
                headers: { "content-type": "text/plain; charset=utf-8", "x-senri-chaos": "injected" },
            });
        }

        if (plan.cut === false) return call(input, init);

        // 本文を切る: Content-Length が分かるのは、応答が来てから
        const res = await call(input, init);
        const length = Number(res.headers.get("content-length"));
        const limit: number | null = plan.cut ?? (res.headers.has("content-length") && Number.isSafeInteger(length) ? Math.floor(length / 2) : null);
        const after = limit === null ? sayFetch(lang, "fetchFirstChunk") : sayFetch(lang, "fetchBytes", { bytes: limit });
        line(plan.latency > 0 ? "fetchDelayedCut" : "fetchCut", { after });
        const short = (bytes: number) => line("fetchNotCut", { bytes });
        if (res.body === null) {
            short(0);
            return res;
        }
        return cutBody(res, limit, short);
    };

    // Bun の fetch には preconnect があるので、元の fetch に渡す(なければ何もしない)
    const preconnect = (...args: unknown[]) => ((base ?? globalThis.fetch) as { preconnect?: (...a: unknown[]) => void }).preconnect?.(...args);
    return Object.assign(broken, { preconnect }) as typeof fetch;
}
