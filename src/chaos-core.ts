// chaos() と createChaos() が共有するもの: オプションの確かめ方・本番の守り・起動時の警告・種から作る乱数・リクエストを壊すミドルウェア
// fetch を壊す部分は src/chaos-fetch.ts(chaos() だけを使うアプリには入らない)
import type { Middleware } from "./context.ts";
import { senriError } from "./errors.ts";
import { terminalLang, type Lang } from "./lang.ts";
import { CHAOS_MESSAGES, type ChaosMessageKey } from "./chaos-messages.ts";
import { addNote } from "./notes.ts";
import { headerOf, markPlainSafe, methodOf, urlOf } from "./plain.ts";
import { ProblemError } from "./problem.ts";
import * as runtime from "./runtime.ts";

/** Options for {@link chaos}. */
export type ChaosOptions = {
    // true と書いたときだけ動く(環境変数の "true" などの文字列では動かない)
    /** Chaos runs only when this is `true`. Anything else (including the string `"true"`) leaves it off. */
    enabled: boolean;
    // 同じ種なら、同じ順番で届いたリクエストが同じように壊れる。省くと毎回ちがう種にして、起動時の警告に出す
    /**
     * The seed of the random choices. With the same seed, requests arriving in the same order are broken the same way.
     * Without it, a random seed is used and printed at startup, so you can pass it to repeat a run.
     */
    seed?: number;
    /** Delays `rate` (0 to 1) of the requests by `ms` milliseconds, or by a random time in `[min, max]`. */
    latency?: { rate: number; ms: number | readonly [number, number] };
    /** Answers `rate` (0 to 1) of the requests with `status` (400 to 599), or with one of the statuses at random. */
    errors?: { rate: number; status: number | readonly number[] };
    /** Throws an exception in `rate` (0 to 1) of the requests, as a bug in a handler would. */
    throws?: { rate: number };
    /** Where the lines about what chaos does go. Default `console.warn`. */
    log?: (line: string) => void;
};

// setTimeout に渡せる最大
const MAX_MS = 2 ** 31 - 1;

export const say = (lang: Lang, key: ChaosMessageKey, params: Record<string, string | number> = {}) =>
    CHAOS_MESSAGES[lang][key].replace(/\{(\w+)\}/g, (_, name: string) => String(params[name]));

const isRate = (rate: unknown) => typeof rate === "number" && rate >= 0 && rate <= 1;
export const isMs = (ms: unknown): ms is number => typeof ms === "number" && Number.isInteger(ms) && ms >= 0 && ms <= MAX_MS;
export const isStatus = (status: unknown): status is number => typeof status === "number" && Number.isInteger(status) && status >= 400 && status <= 599;

export const invalid = (what: string) => senriError("chaos_options", new TypeError(`chaos(): ${what}`));

// 割合と、その割合で入れるもの。fetch でも同じ形を使う(name はエラーの文言に出す前置き。"fetch.latency" など)
export function checkRate(value: { rate?: unknown } | undefined, name: string): number {
    if (value === undefined) return 0;
    if (!isRate(value?.rate)) throw invalid(`${name}.rate must be a number from 0 to 1`);
    return value.rate as number;
}

export function checkLatency(latency: ChaosOptions["latency"], name: string): { rate: number; range: readonly [number, number] } {
    const rate = checkRate(latency, name);
    if (!latency) return { rate, range: [0, 0] };
    const ms = latency.ms;
    const valid = isMs(ms) || (Array.isArray(ms) && ms.length === 2 && isMs(ms[0]) && isMs(ms[1]) && ms[0] <= ms[1]);
    if (!valid) throw invalid(`${name}.ms must be milliseconds (an integer of 0 or more), or [min, max] with min <= max`);
    return { rate, range: typeof ms === "number" ? [ms, ms] : [ms[0], ms[1]] };
}

export function checkErrors(errors: ChaosOptions["errors"], name: string): { rate: number; statuses: number[] } {
    const rate = checkRate(errors, name);
    if (!errors) return { rate, statuses: [] };
    const list = typeof errors.status === "number" ? [errors.status] : errors.status;
    if (!Array.isArray(list) || list.length === 0 || !list.every(isStatus)) throw invalid(`${name}.status must be a status from 400 to 599, or a non-empty array of them`);
    return { rate, statuses: [...list] };
}

// リクエスト側のオプションを確かめて、扱いやすい形にする
export function normalize(options: ChaosOptions) {
    if (typeof options !== "object" || options === null) throw invalid("pass an options object, such as { enabled: true }");
    const { seed, log } = options;
    const latency = checkLatency(options.latency, "latency");
    const errors = checkErrors(options.errors, "errors");
    const throwRate = checkRate(options.throws, "throws");
    if (seed !== undefined && !(typeof seed === "number" && Number.isInteger(seed))) throw invalid("seed must be an integer");
    if (log !== undefined && typeof log !== "function") throw invalid("log must be a function");
    return { latencyRate: latency.rate, range: latency.range, errorRate: errors.rate, statuses: errors.statuses, throwRate };
}

export type RequestConfig = ReturnType<typeof normalize>;

// 種から 0 以上 1 未満の数を順に作る(mulberry32)。Math.random と違って、同じ種なら同じ列になる
export function seededRandom(seed: number): () => number {
    let a = seed >>> 0;
    return () => {
        a = (a + 0x6d2b79f5) >>> 0;
        let t = a;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

export const percent = (rate: number) => `${Math.round(rate * 1000) / 10}%`;

export const msText = ([min, max]: readonly [number, number]) => (min === max ? `${min} ms` : `${min}-${max} ms`);

// [min, max] から 1 つ選ぶ
export const pick = ([min, max]: readonly [number, number], r: number) => min + Math.floor(r * (max - min + 1));

// 本番の守りを通ったあとの、動くときの共通の準備
export type Started = { lang: Lang; log: (line: string) => void; seed: number };

export function start(options: ChaosOptions): Started {
    // 本番の守り。読めないときも、本番かもしれないので止める
    if (!runtime.canReadEnv("NODE_ENV")) {
        throw senriError("chaos_env_unreadable", "chaos(): NODE_ENV is not readable, so it cannot check that this is not production. Run with --allow-env=NODE_ENV");
    }
    if (runtime.env("NODE_ENV") === "production") {
        throw senriError("chaos_production", "chaos(): enabled is true but NODE_ENV is production. Chaos never runs in production; remove it or set enabled: false");
    }
    return {
        lang: terminalLang(),
        log: options.log ?? ((line: string) => console.warn(line)),
        seed: options.seed ?? Math.floor(Math.random() * 2 ** 32),
    };
}

// 起動時の警告で、リクエスト側の行
export function requestLines(lang: Lang, config: RequestConfig): string[] {
    const lines: string[] = [];
    if (config.latencyRate > 0) lines.push(`  ${say(lang, "latency", { rate: percent(config.latencyRate), ms: msText(config.range) })}`);
    if (config.errorRate > 0) lines.push(`  ${say(lang, "errors", { rate: percent(config.errorRate), status: config.statuses.join(", ") })}`);
    if (config.throwRate > 0) lines.push(`  ${say(lang, "throws", { rate: percent(config.throwRate) })}`);
    return lines;
}

// 起動時の警告をまとめて出す(リクエスト側と fetch 側で 1 回だけ)
// Workers とブラウザでは NODE_ENV が読めない(devtools() と同じ見分け方)
export function warnAtStart(started: Started, items: string[], headers: string[]): void {
    const { lang, log, seed } = started;
    const lines = [say(lang, "on"), ...items, `  ${say(lang, "seed", { seed })}`, ...headers];
    if (runtime.isWorkers() || typeof (globalThis as { process?: unknown }).process === "undefined") lines.push(`  ${say(lang, "unknownEnv")}`);
    for (const line of lines) log(`[senri] ${line}`);
}

// 何もしないミドルウェア(enabled が true でないとき)
export const passThrough = () =>
    markPlainSafe<Middleware>(function chaos(_c, next) {
        return next();
    });

// 1 件のリクエストに何をするか
type Plan = { latency: number; status: number | null; threw: boolean };

// X-Senri-Chaos ヘッダーを読む。読めなければ、何が読めなかったかの文字列を返す
// latency=2000 / status=503 / throw / none。カンマで並べられる(none はひとつだけで)
function parseChaosHeader(value: string): Plan | string {
    const plan: Plan = { latency: 0, status: null, threw: false };
    const seen = new Set<string>();
    const parts = value.split(",").map((part) => part.trim().toLowerCase());
    for (const part of parts) {
        const [key, arg, ...rest] = part.split("=").map((s) => s.trim());
        if (!key || rest.length > 0) return `cannot read "${part}"`;
        if (seen.has(key)) return `"${key}" is given twice`;
        seen.add(key);
        if (key === "none" || key === "throw") {
            if (arg !== undefined) return `"${key}" takes no value`;
            if (key === "throw") plan.threw = true;
        } else if (key === "latency") {
            const ms = arg !== undefined && /^\d+$/.test(arg) ? Number(arg) : NaN;
            if (!isMs(ms)) return `latency must be milliseconds, such as latency=2000`;
            plan.latency = ms;
        } else if (key === "status") {
            const status = arg !== undefined && /^\d+$/.test(arg) ? Number(arg) : NaN;
            if (!isStatus(status)) return `status must be from 400 to 599, such as status=503`;
            plan.status = status;
        } else {
            return `unknown "${key}" (use latency=<ms>, status=<400-599>, throw or none)`;
        }
    }
    if (seen.has("none") && seen.size > 1) return `"none" cannot be combined with others`;
    if (plan.threw && plan.status !== null) return `"throw" and "status" cannot be combined`;
    return plan;
}

// ログに出すパス(届いたまま。クエリには秘密が入っていることがあるので出さない)
function pathOf(url: string): string {
    try {
        return new URL(url).pathname;
    } catch {
        return url;
    }
}

// リクエストを壊すミドルウェア
export function requestChaos(config: RequestConfig, started: Started, random: () => number): Middleware {
    const { lang, log } = started;
    // 毎回同じ数だけ引く(割合を 1 つ変えても、ほかの壊れ方の順番がずれないように。ヘッダーで決めたときも引く)
    const draw = (): Plan => {
        const [a, b, c, d, e] = [random(), random(), random(), random(), random()];
        const latency = a < config.latencyRate ? pick(config.range, b) : 0;
        const threw = e < config.throwRate;
        const status = !threw && c < config.errorRate ? config.statuses[Math.floor(d * config.statuses.length)]! : null;
        return { latency, status, threw };
    };

    return markPlainSafe<Middleware>(async function chaos(c, next) {
        const drawn = draw();
        const header = headerOf(c, "x-senri-chaos");
        const plan = header === null ? drawn : parseChaosHeader(header);
        if (typeof plan === "string") {
            throw new ProblemError(400, { title: "Bad X-Senri-Chaos header", detail: `X-Senri-Chaos: ${plan}` });
        }
        if (plan.latency === 0 && plan.status === null && !plan.threw) return next();

        const req = `${methodOf(c)} ${pathOf(urlOf(c))}`;
        const key = plan.latency > 0 ? (plan.threw ? "delayedThrew" : plan.status !== null ? "delayedResponded" : "delayed") : plan.threw ? "threw" : "responded";
        const params = { req, ms: plan.latency, status: plan.status ?? "" };
        const text = (l: Lang) => say(l, key, params) + (header === null ? "" : say(l, "byHeader"));
        log(`[senri] chaos: ${text(lang)}`);
        addNote(c, { layer: "chaos", tag: { en: say("en", "tag"), ja: say("ja", "tag") }, text: { en: text("en"), ja: text("ja") } });

        if (plan.latency > 0) await new Promise((resolve) => setTimeout(resolve, plan.latency));
        if (plan.threw) throw senriError("chaos_throw", "chaos(): an exception thrown on purpose");
        if (plan.status !== null) throw new ProblemError(plan.status, { detail: "Injected by chaos() on purpose" });
        return next();
    });
}
