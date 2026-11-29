/**
 * Chaos mode for development: slows down some requests, answers some with an error status, and throws in some, on
 * purpose, so you can see how your app and its clients behave before it happens in production. With
 * {@link createChaos}, it also makes a `fetch` that slows down and fails, to pass to the clients you want to break
 * (`globalThis.fetch` is never replaced).
 *
 * @example
 * ```ts
 * import { createApp } from "@senrijs/senri";
 * import { chaos } from "@senrijs/senri/chaos";
 *
 * const app = createApp();
 * app.use(chaos({
 *     enabled: true,
 *     seed: 42,
 *     latency: { rate: 0.1, ms: [200, 2000] },
 *     errors: { rate: 0.05, status: [500, 503] },
 *     throws: { rate: 0.02 },
 * }));
 * ```
 *
 * @module
 */
// カオスモードの入口。開発中に、わざと遅延・エラーの状態コード・例外を混ぜる(createChaos() は fetch も壊す)
// 本番では動かない: enabled: true がないと何もしない / NODE_ENV=production ならエラーで止める / 動くときは起動時に大きく警告する
// 何をしたかは 1 件につき 1 行のログと、/_senri の玉ねぎタイムラインに出す
// 中身は src/chaos-core.ts(共有とリクエスト側)と src/chaos-fetch.ts(fetch 側。chaos() だけを使うアプリには入らない)
import type { Middleware } from "./context.ts";
import { normalize, passThrough, requestChaos, requestLines, seededRandom, say, start, warnAtStart, type ChaosOptions } from "./chaos-core.ts";
import { chaosFetch, fetchLines, sayFetch, normalizeFetch, type CreateChaosOptions, type FetchChaos, type FetchChaosRule } from "./chaos-fetch.ts";

export type { ChaosOptions, CreateChaosOptions, FetchChaos, FetchChaosRule };

/**
 * Middleware that breaks requests on purpose, for development: it delays some, answers some with an error status, and
 * throws in some. It runs before the rest of the chain: a request that gets an error status or an exception does not
 * reach the handler.
 *
 * **It never runs in production:**
 * - It does nothing unless `enabled` is `true`
 * - With `enabled: true`, it throws at startup when `NODE_ENV` is `production`, or when `NODE_ENV` cannot be read
 *   (Deno without `--allow-env=NODE_ENV`). On Cloudflare Workers and in the browser, where `NODE_ENV` is not
 *   available, it runs and warns that it cannot check
 * - While it runs, it prints a warning at startup with what it will do and the seed
 *
 * **What it does is shown:** one line per broken request (`log`, default `console.warn`), and in the `/_senri`
 * dashboard's timeline.
 *
 * **Choosing requests:** at random, by `rate`. With `seed`, requests arriving in the same order are broken the same way
 * (concurrent requests take the order they arrive in). A request with the `X-Senri-Chaos` header is broken exactly as
 * the header says, ignoring the rates: `latency=2000` (milliseconds), `status=503`, `throw`, or `none` to leave it
 * alone, comma-separated, as in `latency=500, status=503`. A header that cannot be read is answered with 400.
 *
 * - An error status is an `HttpError` (a `ProblemError`), and an exception is a plain `Error`: both go to `app.onError`
 *   like real ones, so the response has your app's error format (Problem Details with `problemDetails()`)
 * - **The statuses are not added to types.** They happen only in development, so the typed client and OpenAPI do not
 *   include them
 *
 * Throws a `TypeError` when an option is not valid: rates are from 0 to 1, `latency.ms` is milliseconds or `[min, max]`,
 * `errors.status` is from 400 to 599 (or an array of them), and `seed` is an integer.
 *
 * @example
 * ```ts
 * import { createApp } from "@senrijs/senri";
 * import { chaos } from "@senrijs/senri/chaos";
 *
 * const app = createApp();
 * // Turn it on only when you ask for it
 * app.use(chaos({
 *     enabled: process.env.CHAOS === "1",
 *     latency: { rate: 0.1, ms: [200, 2000] },
 *     errors: { rate: 0.05, status: 503 },
 * }));
 *
 * // In a test or a demo: curl -H "X-Senri-Chaos: status=503" http://localhost:3000/
 * ```
 */
export function chaos(options: ChaosOptions): Middleware {
    const config = normalize(options);
    if (options.enabled !== true) return passThrough();
    const started = start(options);
    warnAtStart(started, requestLines(started.lang, config), [`  ${say(started.lang, "header")}`]);
    return requestChaos(config, started, seededRandom(started.seed));
}

/** What {@link createChaos} returns. */
export type Chaos = {
    /** The same middleware as {@link chaos}, for `app.use()`. */
    chaos: Middleware;
    /** A `fetch` that breaks its calls as `fetch` in the options says. Pass it only to what you want to break. */
    fetch: typeof fetch;
};

// fetch 用の乱数の種。リクエスト用と別の列にして、fetch の割合を変えてもリクエストの壊れ方の順番がずれないようにする
const fetchSeed = (seed: number) => (Math.imul(seed ^ 0x9e3779b9, 0x85ebca6b) ^ 0xc2b2ae35) >>> 0;

/**
 * Like {@link chaos}, and also makes a `fetch` that breaks on purpose: for seeing how your app behaves when a database
 * or an outside API is slow or down. **`globalThis.fetch` is never replaced**; pass the returned `fetch` only to the
 * clients you want to break (replacing the global one would break other libraries too).
 *
 * The same guards as {@link chaos}: it does nothing unless `enabled` is `true`, throws at startup when `NODE_ENV` is
 * `production` (or cannot be read), and prints one warning at startup for both the requests and `fetch`. The same seed
 * breaks calls the same way again: requests and `fetch` calls use separate sequences of the seed, so changing a rate of
 * `fetch` does not change how requests are broken.
 *
 * **What `fetch` does to a call** (`fetch` in the options, for every call or as rules matched by host):
 * - `latency`: waits before sending it. An abort while waiting rejects with the abort reason, like `fetch`
 * - `errors`: answers it with the status without sending it. The response has `X-Senri-Chaos: injected`
 * - `fails`: rejects with a `TypeError` without sending it, as `fetch` does when it cannot connect
 * - `cuts`: sends it, and makes the response body stream error with a `TypeError` partway
 *
 * Each broken call is logged in one line (`log`), with the method, the host and the path (not the query). The calls are
 * not shown in the `/_senri` timeline, because the `fetch` does not know which request it is called in.
 *
 * **`X-Senri-Chaos` on a call** breaks that call exactly as it says, ignoring the rates: `latency=2000`, `status=503`,
 * `fail`, `cut` or `cut=100` (bytes), or `none`, comma-separated. A header that cannot be read rejects with a
 * `TypeError`. **The header is always removed before the call is sent, even when chaos is off,** so it never goes out.
 *
 * Throws a `TypeError` when an option is not valid (see {@link chaos}; `fetch` takes the same rates, and `cuts.after` is
 * a number of bytes).
 *
 * @example
 * ```ts
 * import { createApp } from "@senrijs/senri";
 * import { createChaos } from "@senrijs/senri/chaos";
 *
 * const { chaos, fetch: chaosFetch } = createChaos({
 *     enabled: process.env.CHAOS === "1",
 *     fetch: [
 *         { match: "api.example.com", latency: { rate: 0.2, ms: [500, 3000] }, fails: { rate: 0.05 } },
 *         { match: /\.internal$/, errors: { rate: 0.1, status: 503 }, cuts: { rate: 0.05 } },
 *     ],
 * });
 * const app = createApp();
 * app.use(chaos);
 * const db = createClient({ fetch: chaosFetch });
 *
 * // In a test: break one call exactly
 * await chaosFetch("https://api.example.com/users", { headers: { "X-Senri-Chaos": "status=503" } });
 * ```
 */
export function createChaos(options: CreateChaosOptions): Chaos {
    const config = normalize(options);
    const rules = normalizeFetch(options);
    if (options.enabled !== true) return { chaos: passThrough(), fetch: chaosFetch(rules, options, null, Math.random) };
    const started = start(options);
    const { lang } = started;
    warnAtStart(started, [...requestLines(lang, config), ...fetchLines(lang, rules)], [`  ${say(lang, "header")}`, `  ${sayFetch(lang, "fetchHeader")}`]);
    return {
        chaos: requestChaos(config, started, seededRandom(started.seed)),
        fetch: chaosFetch(rules, options, started, seededRandom(fetchSeed(started.seed))),
    };
}
