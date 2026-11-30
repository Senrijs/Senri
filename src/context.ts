import { requestPathname, splitPath } from "./router.ts";
import { isConnectionInfo } from "./connection.ts";
import type { Timing } from "./compose.ts";
import { parseJson, readBody } from "./body.ts";
import { HttpError, senriError } from "./errors.ts";

// そのままレスポンスのボディにできるもの(JSON にはしない)
// TypedArray は SharedArrayBuffer のもの以外(Response のボディにできないので)
/** Values sent as the response body as they are (not as JSON). */
export type BodyValue = Blob | ArrayBuffer | ArrayBufferView<ArrayBuffer> | ReadableStream | FormData | URLSearchParams;

// JSON にするオブジェクト。関数(call を持つ)と Promise(then を持つ)は object でもあるので、ここで外す
// 関数を返すのはたいてい呼び忘れ、Promise は二重に包んでしまったときに起きる
/** Objects sent as JSON. Functions and promises are excluded (returning them is usually a mistake). */
export type JsonObject = object & { call?: never; then?: never };

// c.json() / c.text() の戻り値の型。Response に、型のためだけの印(~typed)を足す
// 実行時は本物の Response で、~typed は無い(読むと undefined)
/**
 * The return type of {@link Context.json} and {@link Context.text}: a `Response` that also carries, for types only,
 * the body type `T`, the status `S` and the format `F`. A typed client (`@senrijs/senri/client`) uses it to type
 * responses by status. At runtime it is a plain `Response`; the `~typed` property does not exist.
 */
export interface TypedResponse<T = unknown, S extends number = number, F extends "json" | "text" = "json"> extends Response {
    /** Type information only; not present at runtime. */
    readonly "~typed": { readonly data: T; readonly status: S; readonly format: F };
}

/**
 * What a handler, middleware, `onError` or `notFound` can return:
 * - `Response`: used as is
 * - `string`: a `text/plain; charset=utf-8` response
 * - `Blob`, `ArrayBuffer`, typed arrays, `ReadableStream`, `FormData`, `URLSearchParams`: used as the body
 * - any other object: serialized as JSON
 *
 * Functions and promises are rejected by the type; `undefined` / `null` throw at runtime.
 */
export type HandlerResult = Response | string | BodyValue | JsonObject;

function isBodyValue(value: unknown): value is BodyValue {
    return (
        value instanceof Blob ||
        value instanceof ArrayBuffer ||
        ArrayBuffer.isView(value) ||
        value instanceof ReadableStream ||
        value instanceof FormData ||
        value instanceof URLSearchParams
    );
}

// ボディの種類から決まる Content-Type。Bun は Headers に入れてくれないので、ランタイム差が出ないよう自分で入れる
// FormData は boundary 付きの値を Response が作るので、ここでは決めない
function contentTypeOf(value: BodyValue): string | undefined {
    if (value instanceof Blob) return value.type || undefined;
    if (value instanceof URLSearchParams) return "application/x-www-form-urlencoded;charset=UTF-8";
    return undefined;
}

// c.text() / c.json() / c.html() の既定の Content-Type。Response は渡された Headers をコピーして使うので、共有してよい
// (オブジェクトリテラルを渡すより速い。毎回 Headers に変換しなくて済むため)
const TEXT_HEADERS = new Headers({ "content-type": "text/plain; charset=utf-8" });
const JSON_HEADERS = new Headers({ "content-type": "application/json" });
const HTML_HEADERS = new Headers({ "content-type": "text/html; charset=utf-8" });
// Deno で動いているか。読み込んだときに 1 回だけ見る(runtime.ts を読み込むより小さい)
const DENO = "Deno" in globalThis;

/** A status code accepted by {@link Context.redirect}. */
export type RedirectStatus = 301 | 302 | 303 | 307 | 308;

// c.redirect() の値を、Location ヘッダーに入れる形にする
// - CR / LF はエラー。Headers は末尾の "\r\n" を黙って消し、new URL() も途中の改行を消すので、先に自分で確かめる
// - ASCII だけなら、そのまま(相対パスも通す)
// - ASCII 以外は、Bun / Deno / Node / ブラウザは投げ、workerd はそのまま送る。ランタイムで差が出ないよう、ここでエンコードする
//   - スキームから始まる絶対 URL は new URL() に任せる(ホスト名は punycode に、パスなどはパーセントエンコードに)
//   - それ以外は ASCII 以外の部分だけエンコードする(%2F などを二重にエンコードしない)
function toLocation(location: string): string {
    let cause: unknown;
    if (!/[\r\n]/.test(location)) {
        try {
            if (!/[^\x00-\x7f]/.test(location)) return location;
            return /^[a-z][a-z\d+.-]*:/i.test(location)
                ? new URL(location).href
                : location.replace(/[^\x00-\x7f]+/g, (s) => encodeURIComponent(s));
        } catch (err) {
            // 不正なサロゲート(encodeURIComponent)や、URL にならない値(new URL)
            cause = err;
        }
    }
    throw senriError("redirect_location", new TypeError(`Invalid redirect location: ${JSON.stringify(location)}`, { cause }));
}

// init のオブジェクトは毎回作る。Bun.serve では、同じ init を使い回した Response を返すと
// HTTP のスループットが数分の1に落ちる(プロセス内で fetch を呼ぶだけでは差が出ない。bench/http.ts で確認)
function initOf(status: number, type: string | null | undefined, headers: Headers): ResponseInit {
    return { status, headers: type ? { "content-type": type } : headers };
}

// Cloudflare Workers の fetch(req, env, ctx) の ctx。使う部分だけ自分で書く(Workers の型には依存しない)
/** The `ctx` argument of Cloudflare Workers' `fetch(req, env, ctx)`. Only the parts used here are typed. */
export type ExecutionContext = {
    /** Keeps the Worker running until the promise settles, after the response is sent. */
    waitUntil(promise: Promise<unknown>): void;
    /** Lets the request fall through to the origin if the Worker throws. */
    passThroughOnException(): void;
};

// アプリの型の指定は2通り:
// - createApp<{ user: User }>(): c.set / c.get で使う変数の型だけ(以前からの書き方)
// - createApp<{ Bindings: Env; Variables: { user: User } }>(): Workers の env(c.env)の型も決める
// Bindings か Variables を持っていれば後者として読む
// (0 extends 1 & E は、E が any かどうか。any なら any のまま返す)
/** The variables type (`c.set` / `c.get`) of an app type: `E["Variables"]` in the `{ Bindings, Variables }` form, otherwise `E` itself. */
export type VariablesOf<E> =
    0 extends 1 & E
        ? any
        : E extends { Bindings: object } | { Variables: object }
          ? E extends { Variables: infer V extends object }
              ? V
              : Record<string, unknown>
          : E;
/** The bindings type (`c.env`) of an app type: `E["Bindings"]` in the `{ Bindings, Variables }` form, otherwise `unknown`. */
export type BindingsOf<E> = 0 extends 1 & E ? any : E extends { Bindings: infer B extends object } ? B : unknown;

// アプリの型 V に、変数を足す({ Bindings, Variables } の形なら Variables に足す)。X が {} なら V のまま
/** The app type `V` with the variables `X` added (to `Variables` in the `{ Bindings, Variables }` form). */
export type WithVars<V, X> = {} extends X
    ? V
    : 0 extends 1 & V
      ? V
      : V extends { Bindings: object } | { Variables: object }
        ? Omit<V, "Variables"> & { Variables: VariablesOf<V> & X }
        : V & X;

// ルートが Context の型に足すもの(app.get / endpoint() などが、ルートごとに決める)
// - valid: スキーマで確かめた値(c.valid() で読む)
// - params: c.params の型(params のスキーマがあれば変換後、なければ Record<string, string>)
// - vars: ルートの use のミドルウェアが「必ず入れる」と宣言した変数(c.get() に undefined が付かない)
// 3 つとも必ず書く形にする。条件型で読むと、TypeScript が R を「反変」と見て、
// ルートの c を (c: Context) => ... の関数に渡せなくなるため(R["vars"] のように直接読めば、共変になる)
/**
 * What a route adds to the type of its context (`Context<V, R>`). Set by `app.get`, `endpoint()` and the like.
 * - `valid`: the values validated by the route's schemas, read with `c.valid()`
 * - `params`: the type of `c.params` (the `params` schema's output, or `Record<string, string>`)
 * - `vars`: variables that the route's middleware declare they always set, so `c.get()` has no `undefined`
 *
 * A route's context can be passed where a plain `Context` is expected, unless its `params` schema changes the values
 * to something other than strings (then `c.params` is not a `Record<string, string>`).
 */
export type RouteInfo = { valid: object; params: unknown; vars: object };

/** The {@link RouteInfo} of a context outside any route (middleware, `onError`) or of a route without options. */
export type NoRoute = { valid: {}; params: Record<string, string>; vars: {} };

// ルートのオプションのないハンドラーで、表やルーターの use が「必ず入れる」変数だけを足したもの
/** The {@link RouteInfo} of a route without options, under middleware that always sets the variables `X`. */
export type VarsRoute<X extends object> = { valid: {}; params: Record<string, string>; vars: X };

// V はアプリの型(上の2通りのどちらか)。createApp<...>() で決める
// 既定の any は「どのアプリでも使える」という意味。logger() のような汎用ミドルウェアのため
// R はルートが足すもの(RouteInfo)。c.params の型は P とは別に R で決める("int" の params は、第1引数だけ数になるので)
/**
 * A route handler. Receives the path parameters and the context, and returns a {@link HandlerResult}.
 * `P` is the parameters, `V` the app's type, and `R` what the route adds to the context ({@link RouteInfo}).
 */
export type Handler<P = Record<string, string>, V extends object = any, R extends RouteInfo = NoRoute> = (
    params: P,
    c: Context<V, R>,
) => HandlerResult | Promise<HandlerResult>;

/** Runs the rest of the chain and returns its response. Throws if called twice. */
export type Next = () => Promise<Response>;

// ミドルウェアの宣言(型だけ。実行時には何もない)
// - vars: next() の前に必ず c.set() する変数。ルートの use に入れると、そのルートの c.get() から undefined が消える
// - errors: 投げうる状態コード(HttpError)。本文は app.onError が作る。型付きクライアントの型に出る
// vars は宣言した人の約束で、Senri は実行時に確かめない
/**
 * What a middleware declares about itself, for types only (see {@link Middleware}).
 * - `vars`: variables it always sets with `c.set()` before calling `next()`
 * - `errors`: the statuses it may respond with by throwing an {@link HttpError} (the body comes from `app.onError`)
 *
 * Senri does not check `vars` at runtime: it is a promise made by whoever declares it.
 */
export type MiddlewareDecl = { vars?: object; errors?: number };

/**
 * Middleware. Call `next()` to run the rest of the chain, then either return nothing to use its response,
 * or return a value to respond with that instead. Returning a value without calling `next()` stops the chain there.
 * Returning nothing without calling `next()` is an error.
 *
 * `V` is the app's type the middleware reads. `D` declares what it adds ({@link MiddlewareDecl}): put it in a route's
 * `use`, and the variables in `D["vars"]` are typed in that route's `c.get()` without `undefined`, and the statuses in
 * `D["errors"]` are typed in a typed client. `D` is not checked at runtime: if the middleware does not set a declared
 * variable, the type and the value disagree.
 *
 * @example
 * ```ts
 * import { HttpError, type Middleware } from "@senrijs/senri";
 *
 * const requireUser: Middleware<{}, { vars: { user: User }; errors: 401 }> = async (c, next) => {
 *     const user = await findUser(c);
 *     if (!user) throw new HttpError(401, "401 Unauthorized");
 *     c.set("user", user);
 *     return next();
 * };
 * ```
 */
export type Middleware<V extends object = any, D extends MiddlewareDecl = {}> = ((
    c: Context<WithVars<V, D extends { vars: infer X extends object } ? X : {}>>,
    next: Next,
) => HandlerResult | void | Promise<HandlerResult | void>) & {
    /** Type information only; not present at runtime. */
    readonly "~middleware"?: D;
};

/** Turns a union into an intersection (`A | B` → `A & B`). */
export type UnionToIntersection<U> = (U extends unknown ? (x: U) => void : never) extends (x: infer I) => void ? I : never;

// use に並べたミドルウェアが読む変数の型を合わせる(Middleware<{ user: User }> なら { user: User })
// 「あるかもしれない」変数として足す(c.get() には undefined が付く)。型を決めていないもの(logger() など)は何も足さない
/** The variables read by a list of middleware: `Middleware<{ user: User }>` adds `{ user: User }` (possibly unset). */
export type MiddlewareVars<U> = U extends readonly (infer M)[]
    ? [M] extends [never]
        ? {}
        : UnionToIntersection<M extends (c: Context<infer X, any>, next: any) => any ? (0 extends 1 & X ? {} : VariablesOf<X>) : {}>
    : {};

// 宣言(Middleware<V, D> の D)を読む
type DeclOf<M> = M extends { readonly "~middleware"?: infer D } ? D : {};

// use に並べたミドルウェアが「必ず入れる」と宣言した変数
/** The variables a list of middleware declare they always set (`Middleware<V, { vars: ... }>`). */
export type MiddlewareProvides<U> = U extends readonly (infer M)[]
    ? [M] extends [never]
        ? {}
        : UnionToIntersection<M extends unknown ? (DeclOf<M> extends { vars: infer X extends object } ? X : {}) : never>
    : {};

// use に並べたミドルウェアの変数の型が、アプリの型(と、ほかのミドルウェアの宣言)と食い違っていないか
// - ミドルウェアの c の変数(読むものと、宣言して入れるもの)を、同じ名前のアプリの変数と比べる。両方向に代入できなければ食い違い
//   (読む側だけ広くても、その c で c.set() すれば、アプリの型にない値を入れられるため)
// - 名前を決めていない変数(既定の Record<string, unknown> や any)とは比べない
// 食い違うと、ミドルウェアの中の c.get() の型か、ハンドラーの c.get() の型のどちらかが嘘になる
// (jwt() のように Middleware<any, { vars }> のものは、c からは読めないので、宣言の vars も足す)
type VarsOfMiddleware<M> = NotAny<M extends (c: Context<infer W, any>, next: any) => any ? AppVars<W> : {}> &
    (DeclOf<M> extends { vars: infer X extends object } ? X : {});
type NotAny<T> = 0 extends 1 & T ? {} : T;
type AppVars<V> = 0 extends 1 & V ? {} : VariablesOf<V>;
type KnownKeys<T> = keyof { [K in keyof T as string extends K ? never : number extends K ? never : symbol extends K ? never : K]: 0 };
type Mismatched<M, Env> = {
    [K in KnownKeys<VarsOfMiddleware<M>> & KnownKeys<Env>]: [VarsOfMiddleware<M>[K]] extends [Env[K]] ? ([Env[K]] extends [VarsOfMiddleware<M>[K]] ? never : K) : K;
}[KnownKeys<VarsOfMiddleware<M>> & KnownKeys<Env>];
/**
 * Rejects a `use` list `U` whose middleware types a variable differently from the app's type `V` (with the variables `X`
 * already set, and those the other middleware in `U` declare). Variables the app does not name are not compared.
 * Gives `unknown` when the list is fine, or a type whose missing property names the variables.
 */
export type CheckUseVars<U, V, X extends object = {}> = [U] extends [never]
    ? unknown
    : U extends readonly (infer M)[]
      ? [M] extends [never]
          ? unknown
          : [M extends unknown ? Mismatched<M, AppVars<V> & X & MiddlewareProvides<U>> : never] extends [infer Bad]
            ? [Bad] extends [never]
                ? unknown
                : { use: { [K in `A middleware in use types the variable "${Bad & string}" differently from the app (or from another middleware)`]: true } }
            : unknown
      : unknown;

// app.use(mw) の 1 つのミドルウェアについて、CheckUseVars と同じことを確かめる
/** Like {@link CheckUseVars} for one middleware `M` given to `app.use()`: `unknown`, or a type whose missing property names the variables. */
export type CheckMiddlewareVars<M, V, X extends object = {}> = CheckUseVars<[M], V, X> extends { use: infer P } ? P : unknown;

// use に並べたミドルウェアが投げうる状態コード
/** The statuses a list of middleware declare they may respond with (`Middleware<V, { errors: ... }>`). */
export type MiddlewareErrors<U> = U extends readonly (infer M)[] ? (M extends unknown ? (DeclOf<M> extends { errors: infer E extends number } ? E : never) : never) : never;

// スキーマで確かめた値(src/validate.ts が入れる)。c.valid() で読む
const validated = new WeakMap<Context<any, any>, Record<string, unknown>>();

export function setValidated(c: Context<any, any>, target: string, value: unknown): void {
    let values = validated.get(c);
    if (!values) validated.set(c, (values = {}));
    values[target] = value;
}

// app.fetch に渡された元のリクエストと2つ目の引数を読む(Context の外から。@senrijs/senri/ip で使う)
// Context のメソッドにしないのは、使わないアプリのバンドルに入れないため
export let connectionOf: (c: Context<any, any>) => { req: Request; info: unknown };

// status と c.header() のヘッダーを読む。pathname を渡すと、それを覚えさせる(Node のアダプターだけが使う。src/lazy-context.ts)
export let nodeState: (c: Context<any, any>, pathname?: string) => [number, Headers | undefined];

/**
 * The per-request context passed to handlers and middleware as `c`.
 * Holds the request, path parameters, variables, and the status and headers to add to the response.
 */
export class Context<V extends object = any, out R extends RouteInfo = NoRoute> {
    // ふつうのプロパティ(ここでは定義だけ)。Bun / Deno / Workers / ブラウザでは、読み方が速さに影響しないように getter にしない
    /** The request. Middleware may replace it (for example, with a body that has a size limit). */
    declare req: Request;
    #status = 200;
    // c.header() で初めて作る(ほとんどのリクエストでは使わないので、毎回作らない)
    #headers: Headers | undefined;
    #segments: string[] | undefined;
    // 取り出したままの pathname と、正規化したパス(c.path)
    #pathname: string | undefined;
    #path: string | undefined;
    // c.set() で初めて作る
    #vars: Map<string, unknown> | undefined;
    // 一度読んだボディ(ミドルウェアとハンドラーの両方から読めるように覚えておく)
    #body: Promise<unknown> | undefined;
    #json: Promise<unknown> | undefined;
    #bytes: Promise<ArrayBuffer> | undefined;
    #string: Promise<string> | undefined;
    #query: URLSearchParams | undefined;
    /**
     * The error being handled. Set when an error is thrown that is not an {@link HttpError},
     * or is an `HttpError` with status 500 or above; `undefined` otherwise. `logger()` prints it.
     */
    error: unknown = undefined;
    // マッチしたルートのパターン("/users/:id")。見つからなければ undefined
    // ミドルウェアより先にマッチするので、next() の前から読める(ログやダッシュボードの集計用)
    /** The matched route's pattern (`"/users/:id"`), or `undefined` if none matched. Set before middleware runs. */
    route: string | undefined = undefined;
    // パスパラメーター。ハンドラーでは第1引数でも受け取れる
    // 型はルートが決める(params のスキーマがあれば変換後の値、なければパスから取ったもの。ミドルウェアでは Record<string, string>)
    // スキーマで変換した値が入るのは、ハンドラーが動いている間だけ。終わったら文字列に戻す(src/validate.ts)
    /**
     * The path parameters. Handlers also receive them as the first argument.
     * When the route has a `params` schema, this is the schema's output while the handler runs (and so is its type
     * in the handler); before and after that (in middleware and `onError`), it is the strings from the path.
     * With `{ id: "int" }`, it keeps the strings.
     */
    params: R["params"] = {} as R["params"];
    #timings: Timing[] | undefined;
    // json() / text() / html() で最後に作った Response。ヘッダーはこの Response だけのものなので、finalize() で作り直さずに直接足す
    #made: Response | undefined;

    // app.fetch に渡された元のリクエストと2つ目の引数(@senrijs/senri/ip の getIp で使う)
    // Bun の requestIP は元のリクエストでしか答えないので、c.req が差し替えられても元のほうで聞く
    // (Node のアダプターから来たときは、接続元は info にあるので req は読まれない)
    #original: Request;
    #info: unknown;

    static {
        connectionOf = (c) => ({ req: c.#original, info: c.#info });
        // Node のアダプターだけが使う(src/lazy-context.ts)。Context の中に置くと、使わないアプリにも入るので外に出す
        nodeState = (c, pathname) => {
            if (pathname !== undefined) c.#pathname = pathname;
            return [c.#status, c.#headers];
        };
    }

    #ctx: ExecutionContext | undefined;

    /** Created by the app for each request; app code does not normally call it. The arguments are those of `app.fetch`. */
    constructor(req: Request, info?: unknown, ctx?: ExecutionContext) {
        this.req = req;
        this.#original = req;
        this.#info = info;
        this.#ctx = ctx;
    }

    // Cloudflare Workers の env(KV や環境変数などのバインディング)。型は createApp<{ Bindings: ... }>() で決める
    // Bun の server や Deno の info(接続元を知るためのもの)は env ではないので、そのときは undefined
    /**
     * The second argument of `app.fetch`: on Cloudflare Workers, the `env` bindings (typed with `createApp<{ Bindings: Env }>()`).
     * `undefined` when it is Bun's server or Deno-style connection info (Bun, Deno, `@senrijs/senri/node`).
     */
    get env(): BindingsOf<V> {
        return (isConnectionInfo(this.#info) ? undefined : this.#info) as BindingsOf<V>;
    }

    // Cloudflare Workers の ctx(waitUntil など)。Workers 以外では渡されないので、読むとエラーにする
    /** Cloudflare Workers' execution context (`waitUntil` and so on). Throws when it was not passed to `app.fetch`. */
    get executionCtx(): ExecutionContext {
        if (!this.#ctx) {
            throw senriError("no_execution_ctx", "c.executionCtx is only available on Cloudflare Workers");
        }
        return this.#ctx;
    }

    // パスをデコードして "/" で分けたもの。ルーターもミドルウェアもこれを見る
    // 初めて読んだときに1回だけ作る。エンコードが不正なら HttpError(400) を投げる
    /**
     * The decoded path split by `/`, without empty segments (`"/a//b/"` → `["a", "b"]`).
     * Throws an {@link HttpError} 400 for invalid encoding, `%2F`, or `.` / `..` segments.
     */
    get segments(): readonly string[] {
        this.#segments ??= splitPath(this.#rawPathname());
        return this.#segments;
    }

    // req.url から取り出したままの pathname(1回だけ取り出す)。おかしなリクエストなら HttpError(400) を投げる
    #rawPathname(): string {
        this.#pathname ??= requestPathname(this.req);
        return this.#pathname;
    }

    // 正規化・デコード済みのパス("//admin/" → "/admin"、"/%61dmin" → "/admin")
    // パスで判定するミドルウェアは、req.url ではなくこちらを使うこと
    /**
     * The normalized, decoded path (`"//admin/"` → `"/admin"`, `"/%61dmin"` → `"/admin"`).
     * Middleware that checks paths should use this, not `req.url`. Throws an {@link HttpError} 400 in the same cases as `segments`.
     */
    get path(): string {
        if (this.#path === undefined) {
            const p = this.#rawPathname();
            // エンコードも、連続・末尾のスラッシュもなければ、取り出したままのものと同じ(分割もつなぎ直しもしない)
            // ("." のセグメントは requestPathname が new URL() で解決済みなので、ここには来ない)
            const clean = !p.includes("%") && !p.includes("//") && (p.length === 1 || !p.endsWith("/"));
            this.#path = clean ? p : "/" + this.segments.join("/");
        }
        return this.#path;
    }

    // 開発モードのときだけ、ミドルウェアとハンドラーの通過時間が入る(外側から順)
    // 自分より内側の層は、next() が終わったあとに読める
    /**
     * Time spent in each middleware and the handler, outermost first. Filled only in development mode; empty otherwise.
     * Entries for inner layers are available after `next()` returns.
     */
    get timings(): Timing[] {
        return (this.#timings ??= []);
    }

    // ルートに渡したスキーマで確かめた値。c.valid("body") / c.valid("query")
    // (スキーマを渡していないものは型エラー。JS から呼んだときは、分かりやすいエラーにする)
    /**
     * A value validated by the route's schema: `c.valid("query")` or `c.valid("body")`.
     * Throws if the route has no schema for `target`.
     */
    valid<K extends keyof R["valid"] & string>(target: K): R["valid"][K] {
        const values = validated.get(this);
        if (!values || !(target in values)) {
            throw senriError("no_valid", `c.valid("${target}"): no schema for ${target}`);
        }
        return values[target] as R["valid"][K];
    }

    // ミドルウェアからハンドラーへ値を渡す(ログインしたユーザーなど)
    /** Sets a variable for later middleware and the handler (the logged-in user, for example). */
    set<K extends keyof (VariablesOf<V> & R["vars"]) & string>(key: K, value: (VariablesOf<V> & R["vars"])[K]): this {
        (this.#vars ??= new Map()).set(key, value);
        return this;
    }

    // set していなければ undefined(ミドルウェアが動かなかったときなど)
    // 1 つ目: ルートの use のミドルウェアが「必ず入れる」と宣言したもの。2 つ目: アプリの型にあるもの(入っていなければ undefined)
    // (条件型の戻り値にすると、R の変性が崩れるので、オーバーロードに分ける)
    /**
     * Reads a variable that the route's middleware declare they always set (`Middleware<V, { vars }>` in `use`),
     * typed without `undefined`. That declaration is not checked at runtime.
     */
    get<K extends keyof R["vars"] & string>(key: K): R["vars"][K];
    /** Reads a variable set with {@link Context.set}, or `undefined` if it was not set. */
    get<K extends keyof VariablesOf<V> & string>(key: K): VariablesOf<V>[K] | undefined;
    get(key: string): unknown {
        return this.#vars?.get(key);
    }

    // --- クエリ ---

    #searchParams(): URLSearchParams {
        this.#query ??= new URL(this.req.url).searchParams;
        return this.#query;
    }

    // c.query("page") で1つ(なければ undefined)、c.query() で全部(同じ名前が複数あれば最後の値)
    /** All query parameters. For repeated names, the last value. */
    query(): Record<string, string>;
    /** One query parameter, or `undefined`. For repeated names, the last value. */
    query(name: string): string | undefined;
    /** One query parameter (with `name`), or all of them (without it). For repeated names, the last value. */
    query(name?: string): string | undefined | Record<string, string> {
        const params = this.#searchParams();
        if (name !== undefined) {
            const all = params.getAll(name);
            return all.length > 0 ? all[all.length - 1] : undefined;
        }
        return Object.fromEntries(params);
    }

    // 同じ名前のものを全部(?tag=a&tag=b → ["a", "b"])
    /** All values of a repeated query parameter (`?tag=a&tag=b` → `["a", "b"]`). */
    queries(name: string): string[] {
        return this.#searchParams().getAll(name);
    }

    // --- ボディ ---

    // Content-Type に合わせて読む(JSON / フォーム / テキスト / それ以外は ArrayBuffer。src/body.ts)
    // 一度読んだら覚えておくので、何度呼んでもよい
    /**
     * Reads the request body according to its `Content-Type`. The result is cached, so it can be called more than once.
     * - `application/json` and `*+json`: parsed JSON (invalid JSON throws an {@link HttpError} 400)
     * - `application/x-www-form-urlencoded` and `multipart/form-data`: a {@link FormBody}
     * - `text/*`: a string
     * - anything else: an `ArrayBuffer`
     *
     * `T` is not checked at runtime; use a `body` schema to validate.
     */
    body<T = unknown>(): Promise<T> {
        this.#body ??= readBody(this.req, this.#bytes, () => this.#text(), () => this.bodyBytes());
        return this.#body as Promise<T>;
    }

    // Content-Type を見ずに JSON として読む(壊れていたら・空なら 400)。c.json() は応答を作るほうなので、名前を分ける
    /**
     * Reads the request body as JSON, whatever its `Content-Type`. Invalid or empty JSON throws an {@link HttpError} 400.
     * The result is cached. It shares the read with {@link Context.body}, so both can be called on the same request.
     * Like `c.body()`, it is subject to the body limit (413 over it).
     *
     * `T` is not checked at runtime; use a `body` schema to validate.
     */
    bodyJson<T = unknown>(): Promise<T> {
        this.#json ??= this.#text().then(parseJson);
        return this.#json as Promise<T>;
    }

    // 本文を文字列で読む(1回だけ)。c.bodyBytes() を先に呼んでいれば、そのバイト列から
    // 先に呼んでいなければ req.text() で読む(バイト列から文字列にするより、Bun で 1 µs ほど速い)
    #text(): Promise<string> {
        return (this.#string ??= this.#bytes ? this.#bytes.then((b) => new TextDecoder().decode(b)) : this.req.text());
    }

    // 本文をそのまま読む。先に呼んでおけば、c.body() と c.bodyJson() もここから読む
    // 本文を文字列やフォームとして読んだあと(c.req.text() なども)は、元のバイト列が残っていないのでエラー
    /**
     * Reads the request body as an `ArrayBuffer`, whatever its `Content-Type`. The result is cached (the same
     * `ArrayBuffer` every time). Called first, it can be followed by {@link Context.body} and {@link Context.bodyJson},
     * which then read from these bytes (for example, middleware that checks a webhook signature, then a `body` schema).
     * Called after the body was read as text or a form (by `c.body()`, `c.bodyJson()`, a `body` schema or `c.req.text()`),
     * it rejects, because the original bytes are gone. Like `c.body()`, it is subject to the body limit (413 over it).
     */
    bodyBytes(): Promise<ArrayBuffer> {
        if (!this.#bytes && this.req.bodyUsed) return Promise.reject(senriError("body_bytes_after_read", "c.bodyBytes(): the request body has already been read"));
        this.#bytes ??= this.req.arrayBuffer();
        return this.#bytes;
    }

    /**
     * Sets the status for responses built from returned values, {@link Context.json}, {@link Context.text} and {@link Context.html}.
     * A `Response` returned directly and {@link Context.redirect} keep their own status.
     *
     * The status is not kept in the type: after `c.status(404)`, `c.json(body)` is typed as 200 but the response is 404.
     * Write `c.json(body, 404)` there. Development mode warns about it.
     */
    status(code: number): this {
        this.#status = code;
        return this;
    }

    // ここで設定したヘッダーは、最後に finalize() で1回だけレスポンスに足される
    // なので、Response を直接返したときも、エラーのときも、next() のあとに設定しても効く
    /**
     * Sets a response header. Headers are added to the final response once, so they also apply to a `Response`
     * returned directly, to error responses, and when set after `next()`.
     * `Set-Cookie` is appended; other names are overwritten. A `Content-Type` or `Location` already on the response is kept.
     */
    header(name: string, value: string): this {
        // Set-Cookie は1つのレスポンスに何個も付けるものなので、上書きせずに足す
        const headers = (this.#headers ??= new Headers());
        if (name.toLowerCase() === "set-cookie") {
            headers.append(name, value);
        } else {
            headers.set(name, value);
        }
        return this;
    }

    // json() と text() と html() は Content-Type と status だけ決める(ほかのヘッダーは finalize() で足す)
    // 共有の #headers を書き換えないので、json() のあとに text() しても Content-Type が混ざらない
    // 戻り値の型に、本文の型と status を残す(型付きクライアントが status ごとに型を分けるため。実行時は Response のまま)
    // status を省いたときは 200 として型を付ける(c.status() で決めた status は、型には残らない)
    // 省いたときの形を先に書く。1 つだけだと、戻り値の型を書いた関数の中で S がそこから決まってしまい、
    // 実行時は 200 なのに型は 404、のようになる(#144)
    /**
     * A JSON response (`application/json`, unless `Content-Type` was set with {@link Context.header}).
     * The return type keeps the body type and `status` ({@link TypedResponse}), so a typed client can tell
     * responses apart by status. Without `status`, the type assumes 200 (a status set with `c.status()` is not typed).
     */
    json<T>(data: T): TypedResponse<T, 200, "json">;
    /**
     * A JSON response (`application/json`, unless `Content-Type` was set with {@link Context.header}).
     * The return type keeps the body type and `status` ({@link TypedResponse}), so a typed client can tell
     * responses apart by status. Without `status`, the type assumes 200 (a status set with `c.status()` is not typed).
     */
    json<T, S extends number = 200>(data: T, status?: S): TypedResponse<T, S, "json">;
    json<T, S extends number = 200>(data: T, status?: S): TypedResponse<T, S, "json"> {
        return this.#make(JSON.stringify(data), status, JSON_HEADERS) as TypedResponse<T, S, "json">;
    }

    /**
     * A text response (`text/plain; charset=utf-8`, unless `Content-Type` was set with {@link Context.header}).
     * Like {@link Context.json}, the return type keeps `status` ({@link TypedResponse}).
     */
    text(body: string): TypedResponse<string, 200, "text">;
    /**
     * A text response (`text/plain; charset=utf-8`, unless `Content-Type` was set with {@link Context.header}).
     * Like {@link Context.json}, the return type keeps `status` ({@link TypedResponse}).
     */
    text<S extends number = 200>(body: string, status?: S): TypedResponse<string, S, "text">;
    text<S extends number = 200>(body: string, status?: S): TypedResponse<string, S, "text"> {
        // Deno では、c.header() がなく 200 なら init なしで作る。Deno が text/plain;charset=UTF-8 を付け、
        // ヘッダーの表を作らない近道で書き出せる(VM で 1 割以上速い。docs/design/perf-0.3.md の 6.4)
        // ほかのランタイムでは明示する。Bun は、明示しないと Headers に Content-Type を入れない(Node / Deno は入れる)
        return this.#make(body, status, TEXT_HEADERS, DENO) as TypedResponse<string, S, "text">;
    }

    /**
     * An HTML response (`text/html; charset=utf-8`, unless `Content-Type` was set with {@link Context.header}).
     * `body` is sent as is: escape anything that comes from users yourself.
     *
     * @example
     * ```ts
     * import { createApp } from "@senrijs/senri";
     *
     * const app = createApp();
     * app.get("/", (_, c) => c.html("<h1>Hello</h1>"));
     * app.get("/missing", (_, c) => c.html("<h1>Not here</h1>", 404));
     * ```
     */
    html(body: string, status?: number): Response {
        return this.#make(body, status, HTML_HEADERS);
    }

    #make(body: string, status: number | undefined, headers: Headers, bare?: boolean): Response {
        const s = status ?? this.#status;
        // Response は渡したヘッダーを写して持つので、共有の Headers を渡しても、res.headers はこの Response だけのもの
        const init = bare && s === 200 && !this.#headers ? undefined : initOf(s, this.#headers?.get("content-type"), headers);
        return (this.#made = new Response(body, init));
    }

    // Response.redirect() は絶対 URL しか受けないので使わない(/login のような相対パスも通す)
    // c.status() は見ない。リダイレクトでない status が混ざらないよう、引数だけで決める
    /**
     * A redirect with a `Location` header and no body. `location` can be a relative path or an absolute URL.
     * Headers set with {@link Context.header} are added as usual (`Set-Cookie` and so on), but `location` wins over a `Location` set there.
     * The status set with {@link Context.status} is not used.
     *
     * Non-ASCII characters are encoded, the same way on every runtime. In an absolute URL, `new URL(location).href` does this
     * (the host name becomes punycode); elsewhere only the non-ASCII characters are percent-encoded, so `%2F` stays as it is.
     *
     * Throws a `TypeError` if `status` is not a {@link RedirectStatus}, if `location` contains CR or LF,
     * or if it cannot be encoded (a lone surrogate in a relative location, or an absolute URL that `new URL` rejects).
     * Any other value is accepted, including other sites: check values that come from users (`c.query("next")`, for example) yourself.
     *
     * @example
     * ```ts
     * import { createApp } from "@senrijs/senri";
     * import { setCookie } from "@senrijs/senri/cookie";
     *
     * const app = createApp();
     * app.get("/old", (_, c) => c.redirect("/new", 301));
     * app.post("/login", (_, c) => {
     *     setCookie(c, "session", "abc");
     *     return c.redirect("/dashboard", 303);
     * });
     * ```
     */
    redirect(location: string, status: RedirectStatus = 302): Response {
        if (![301, 302, 303, 307, 308].includes(status)) {
            throw senriError("redirect_status", new TypeError(`Invalid redirect status: ${status} (use 301, 302, 303, 307 or 308)`));
        }
        return new Response(null, { status, headers: { location: toLocation(location) } });
    }

    // 例外で止めて、app の handleError(src/errors.ts)で notFound ハンドラーに回す
    // Context にハンドラーを持たせないので、使わないリクエストのコストは増えない
    /**
     * Stops here and responds with the app's 404: the handler set with `app.notFound`, or the default one.
     * Status 404 is set first, and headers set with {@link Context.header} are added to the response.
     * In a mounted app or router, this app's handler is used.
     *
     * Write `return c.notFound()`. It throws, so code after a bare `c.notFound();` does not run either,
     * but TypeScript only treats that form as stopping when `c` has an explicit type annotation.
     * With the usual `(_, c) =>`, a variable is not narrowed after it, and a handler that ends with it is a type error.
     *
     * It works like throwing an {@link HttpError} 404, except that it goes to the `notFound` handler and not to `onError`:
     * - An outer middleware's `await next()` does not throw; it returns the 404 response. Check `res.status`.
     * - A `try/catch` in the same function catches it. Rethrow it with `if (err instanceof HttpError) throw err`.
     *   To check for a 404, use `err instanceof HttpError && err.status === 404`.
     *
     * Inside the `notFound` handler, it responds with the default 404 instead of calling the handler again.
     * Inside `onError`, it gives the fixed 500, as any error thrown there does.
     *
     * @example
     * ```ts
     * import { createApp } from "@senrijs/senri";
     *
     * const items = new Map([["1", { name: "apple" }]]);
     *
     * const app = createApp();
     * app.notFound((c) => c.json({ error: "not found", path: c.path }));
     * app.get("/items/:id", ({ id }, c) => {
     *     const item = items.get(id);
     *     if (!item) return c.notFound();
     *     return item;
     * });
     * ```
     */
    notFound(): never {
        throw senriError("not_found", new HttpError(404, "404 Not Found"));
    }

    // c.header() で設定したヘッダーを res に足す。app が最後に1回だけ呼ぶ
    // - c.header() の値が優先。ただし Content-Type と Location はレスポンス自身のものが優先
    // - Set-Cookie は足す
    // - c.status() は使わない(Response を直接返したなら、その status を尊重する)
    /**
     * Adds the headers set with {@link Context.header} to `res`. Called once by the app at the end;
     * app code does not normally call it. Responses with a status below 200 are returned unchanged.
     */
    finalize(res: Response): Response {
        const own = this.#headers;
        // 何もなければ作り直さない。101(WebSocket のアップグレード)なども作り直すと壊れる
        if (own === undefined || res.status < 200) return res;
        let hasHeaders = false;
        own.forEach(() => (hasHeaders = true));
        if (!hasHeaders) return res;

        // fetch() や Response.redirect() の Response はヘッダーを変更できないので、新しく作る
        // json() / text() / html() で作ったものは、ヘッダーを誰とも共有していないので、そのまま足す
        const mine = res === this.#made;
        const headers = mine ? res.headers : new Headers(res.headers);
        own.forEach((value, key) => {
            if (key === "set-cookie") return;
            if ((key === "content-type" || key === "location") && headers.has(key)) return;
            headers.set(key, value);
        });
        for (const cookie of own.getSetCookie()) {
            headers.append("set-cookie", cookie);
        }
        return mine ? res : new Response(res.body, { status: res.status, statusText: res.statusText, headers });
    }

    /** Converts a {@link HandlerResult} to a `Response`. Used by the app; throws for functions, `undefined` and `null`. */
    toResponse(value: HandlerResult): Response {
        if (value instanceof Response) {
            return value;
        }
        if (typeof value === "string") {
            return this.text(value);
        }
        if (isBodyValue(value)) {
            const contentType = this.#headers?.get("content-type") ?? contentTypeOf(value);
            // headers: undefined は渡さない(exactOptionalPropertyTypes の利用者の型チェックで、エラーになるので)
            return new Response(
                value,
                contentType ? { status: this.#status, headers: { "content-type": contentType } } : { status: this.#status },
            );
        }
        // 型では防いでいるが、JS から使ったときや as で無理やり通したときのために実行時にも確かめる
        if (typeof value === "function") {
            throw senriError("returned_function", new TypeError("Handler returned a function"));
        }
        if (value === undefined || value === null) {
            throw senriError("returned_nothing", new TypeError("Handler returned undefined or null"));
        }
        return this.json(value);
    }
}

