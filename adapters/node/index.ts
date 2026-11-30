/**
 * Node.js adapter: serves an app with `node:http`.
 * To start on any runtime with a port from `PORT` and graceful shutdown, use `@senrijs/senri/serve` instead.
 *
 * @example
 * ```ts
 * import { createApp } from "@senrijs/senri";
 * import { serve } from "@senrijs/senri/node";
 *
 * const app = createApp();
 * app.get("/", () => "hi");
 * serve(app, { port: 3927 });
 * ```
 *
 * @module
 */
import { createServer, ServerResponse, type IncomingMessage, type Server } from "node:http";
import type { Socket } from "node:net";
import type { Duplex } from "node:stream";
import type { TLSSocket } from "node:tls";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { nodeCoreOf, type AppCore, type Resolved } from "../../src/app.ts";
import { compose } from "../../src/compose.ts";
import type { Context, HandlerResult } from "../../src/context.ts";
import { lazyContext, plainOf } from "../../src/lazy-context.ts";
import { HttpError } from "../../src/errors.ts";
import { checkMaxRequestBodySize, countBytes } from "../../src/middleware/body-limit.ts";
import { attachBodyCap, capBody, declaredLength, type BodyCap } from "../../src/body-cap.ts";
import { isPlainSafe, PlainResponse, type LazyRequest } from "../../src/plain.ts";
import { terminalLang } from "../../src/lang.ts";
import { NODE_MESSAGES } from "./messages.ts";
import { attachNodeSocket, NODE_UPGRADE, UPGRADE_MARKER, type NodeUpgradeSlot } from "../../src/websocket.ts";

/** What `serve()` takes: an app from `createApp()`, or anything with a compatible `fetch`. */
export type FetchApp = {
    // 2つ目の引数には、接続元のアドレスを Deno の info と同じ形で渡す(ダッシュボードの localhost 制限で使う)
    fetch: (req: Request, info?: { remoteAddr: { hostname: string; port: number; transport: "tcp" } }) =>
        | Response
        | Promise<Response>;
};

// Request が解析するので、ここでは文字列のまま渡す(new URL すると2回解析することになる)
function toUrl(req: IncomingMessage): string {
    const protocol = (req.socket as TLSSocket).encrypted ? "https" : "http";
    // HTTP/1.0 などで Host がないこともある
    const host = req.headers.host ?? "localhost";
    // Host は下で URL の文字列につなぐので、区切り文字が入っているとパスやホストが化ける
    // (例: "x/admin#" → http://x/admin#/path となり、パスが /admin になる)
    if (/[\s/?#@\\]/.test(host)) {
        throw new TypeError(`Invalid Host header: ${host}`);
    }
    const target = req.url ?? "/";
    // absolute-form("GET http://host/path HTTP/1.1")ならそのまま使う
    if (/^https?:\/\//i.test(target)) {
        return target;
    }
    // "/" で始まらないもの("@evil.com/x" や "*")は、つなぐとホスト名などに化けるので受け付けない
    // (Node の HTTP パーサーがたいてい先に 400 にするが、念のため)
    if (!target.startsWith("/")) {
        throw new TypeError(`Invalid request target: ${target}`);
    }
    // new URL(target, base) にすると "//admin" が「プロトコル相対 URL」として
    // ホスト名 admin と解釈されてしまうので、文字列でつなぐ
    // Host が "a b" のように不正だと、new Request で TypeError になる
    return `${protocol}://${host}${target}`;
}

function toHeaders(req: IncomingMessage): HeadersInit {
    // Node が配列にするのは Set-Cookie だけ。それ以外は文字列なので、そのまま渡せる(Request がコピーする)
    if (!req.headers["set-cookie"]) return req.headers as Record<string, string>;
    const headers = new Headers();
    for (const [key, value] of Object.entries(req.headers)) {
        if (value === undefined) continue;
        if (Array.isArray(value)) {
            for (const v of value) headers.append(key, v);
        } else {
            headers.set(key, value);
        }
    }
    return headers;
}

// GET / HEAD はボディを持てない(渡すと Request が TypeError を投げる)
// ボディがない(Content-Length も Transfer-Encoding もない)ときは、空のストリームではなく null にする
// (Bun / Deno と同じ。QUERY の「ボディがない」を見分けるのに使う)
function hasBody(req: IncomingMessage): boolean {
    return (
        req.method !== "GET" &&
        req.method !== "HEAD" &&
        (req.headers["content-length"] !== undefined || req.headers["transfer-encoding"] !== undefined)
    );
}

// 本文の上限の箱({ max, exceeded })。serve() の maxRequestBodySize(cap)と、アプリの既定の上限(appCap)の 2 つがある

// - cap(serve() の maxRequestBodySize): Content-Length があれば、読む前に上限と比べている(Node はそれより長い本文を受け取らない)
//   ないとき(チャンク転送)だけ、読みながら数える
// - appCap(createApp({ maxBodySize })): 読むときだけ効く。ルートの bodyLimit() などが外せるよう、上限は読むたびに見る
function bodyOf(req: IncomingMessage, cap: BodyCap | undefined, appCap: BodyCap | undefined): ReadableStream<Uint8Array> {
    let body = Readable.toWeb(req) as unknown as ReadableStream<Uint8Array>;
    if (cap && req.headers["content-length"] === undefined) body = countBytes(body, cap.max, () => (cap.exceeded = true));
    if (appCap) body = capBody(body, appCap, declaredLength(req.headers["content-length"]));
    return body;
}

function toRequest(req: IncomingMessage, signal: AbortSignal, cap?: BodyCap, appCap?: BodyCap): Request {
    return new Request(toUrl(req), {
        method: req.method,
        headers: toHeaders(req),
        body: hasBody(req) ? bodyOf(req, cap, appCap) : undefined,
        // ストリームをボディにするときに必要(読みながら送る「半二重」の指定)
        duplex: "half",
        signal,
    } as RequestInit);
}

async function writeResponse(res: ServerResponse, response: Response) {
    res.statusCode = response.status;
    response.headers.forEach((value, key) => {
        // set-cookie は1つずつ来るので、setHeader で上書きしないよう下でまとめて入れる
        if (key !== "set-cookie") res.setHeader(key, value);
    });
    const cookies = response.headers.getSetCookie();
    if (cookies.length > 0) res.setHeader("set-cookie", cookies);

    if (!response.body) {
        res.end();
        return;
    }

    // 文字列や JSON の本文は1チャンクで終わる。そのときは res.end() で直接書く(速く、Content-Length も付く)
    const reader = response.body.getReader();
    const first = await reader.read();
    if (first.done) {
        res.end();
        return;
    }
    // 次のチャンクを待つと、SSE の最初のイベントが届かなくなるので、ほんの少しだけ様子を見る
    // 1チャンクの本文なら2ティックで終わりが分かる(Node 22 / 24)。間に合わなくても、下で流すだけで壊れない
    let second: Awaited<ReturnType<typeof reader.read>> | undefined;
    const next = reader.read().then(
        (result) => (second = result),
        // 読み取りの失敗は、下の pipeline でも同じように分かる。読み取り待ちを外したときも、ここに来る
        () => {},
    );
    for (let i = 0; i < 4 && !second; i++) await null;
    reader.releaseLock();
    // 外す直前に届いていたチャンクは、ここで受け取る(捨てない)
    await next;
    if (second?.done) {
        res.end(first.value);
        return;
    }
    res.write(first.value);
    if (second) res.write(second.value);

    // 残りは、届いたチャンクから順に流す
    // pipeline は書き込みが詰まったら読むのを待ってくれる(バックプレッシャー)
    await pipeline(Readable.fromWeb(response.body as unknown as import("node:stream/web").ReadableStream), res);
}

// 扱わないメソッド。CONNECT はプロキシ用、TRACE / TRACK はリクエストをそのまま返すので XST 攻撃に使われる
const NOT_IMPLEMENTED = new Set(["CONNECT", "TRACE", "TRACK"]);

function notImplemented(socket: Duplex) {
    const body = "501 Not Implemented";
    socket.end(
        [
            "HTTP/1.1 501 Not Implemented",
            "Content-Type: text/plain; charset=utf-8",
            `Content-Length: ${body.length}`,
            "Connection: close",
            "",
            body,
        ].join("\r\n"),
    );
}

function connectionInfo(req: IncomingMessage) {
    return {
        remoteAddr: { hostname: req.socket.remoteAddress ?? "", port: req.socket.remotePort ?? 0, transport: "tcp" as const },
    };
}

// 本文が上限を超えたとき。残りの本文は読まないので、接続は閉じる
// close: 接続を閉じるか。serve() の maxRequestBodySize(残りを読まない)は閉じる
// アプリの既定の上限(createApp({ maxBodySize }))は、残りを読み捨てる(src/body-cap.ts)ので閉じない
function tooLarge(res: ServerResponse, close = true) {
    // 応答をもう送り始めていたら、413 にはできないので切る
    if (res.headersSent) return void res.destroy();
    for (const name of res.getHeaderNames()) res.removeHeader(name);
    res.writeHead(413, close ? { "content-type": "text/plain; charset=utf-8", connection: "close" } : { "content-type": "text/plain; charset=utf-8" });
    res.end("413 Content Too Large");
}

// アプリの既定の上限(createApp({ maxBodySize }))を超えたとき。本文はアプリの onError が作る(接続は閉じない)
async function appTooLarge(core: AppCore, c: Context<any, any>, res: ServerResponse) {
    // 応答をもう送り始めていたら、413 にはできないので切る
    if (res.headersSent) return void res.destroy();
    for (const name of res.getHeaderNames()) res.removeHeader(name);
    await writeResponse(res, await core.tooLarge(c));
}

function writeFailure(res: ServerResponse, err: unknown) {
    // ここで投げ直すと unhandled rejection でプロセスごと落ちるので、必ず握る
    console.error(err);
    if (res.headersSent) {
        res.destroy();
    } else {
        // 本文の最初の読み取りで失敗したときは、失敗したレスポンスのヘッダーが残っている(Content-Type、Set-Cookie など)
        for (const name of res.getHeaderNames()) res.removeHeader(name);
        res.statusCode = 500;
        res.end("500 Internal Server Error");
    }
}

/**
 * The part of the `ws` package's `WebSocketServer` that {@link serve} uses. Create it with `noServer: true`.
 * Senri does not depend on `ws`; this type only describes what it calls.
 */
export type WebSocketServerLike = {
    /** Completes the WebSocket handshake on the socket (from `ws`). */
    handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer, callback: (socket: any, req: IncomingMessage) => void): void;
    /** `ws` emits `connection` for each upgraded socket; Senri does too, so existing listeners keep working. */
    emit?(event: "connection", socket: unknown, req: IncomingMessage): boolean;
    /** The options the server was created with (`maxPayload` is checked in development mode). */
    options?: { maxPayload?: number };
};

// ws の maxPayload の既定(100 MiB)
const WS_DEFAULT_MAX_PAYLOAD = 100 * 1024 * 1024;


// Upgrade ヘッダーのあるリクエスト(upgrade イベント)。アプリをふつうに動かし(ミドルウェアや認証も通る)、
// ルートが upgradeWebSocket() なら ws に渡す。それ以外の応答(401・404 など)は、そのままソケットに書いて閉じる
async function serveUpgrade(app: FetchApp, req: IncomingMessage, socket: Duplex, head: Buffer, wss: WebSocketServerLike | undefined) {
    // クライアントが先に切ったときなど。聞いていないと、プロセスごと落ちる
    socket.on("error", () => {});
    const controller = new AbortController();
    socket.once("close", () => controller.abort());
    const slot: NodeUpgradeSlot = { server: wss ?? null };

    // upgrade しないときは、ふつうの応答をこのソケットに書く
    const respond = () => {
        const res = new ServerResponse(req);
        res.assignSocket(socket as Socket);
        res.shouldKeepAlive = false;
        res.once("finish", () => socket.end());
        return res;
    };

    let request: Request;
    try {
        request = toRequest(req, controller.signal);
    } catch {
        const res = respond();
        res.statusCode = 400;
        res.end("400 Bad Request");
        return;
    }
    let response: Response;
    try {
        const info = { ...connectionInfo(req), [NODE_UPGRADE]: slot };
        response = await app.fetch(request, info as ReturnType<typeof connectionInfo>);
    } catch (err) {
        if (!controller.signal.aborted) writeFailure(respond(), err);
        return;
    }
    const events = slot.pending;
    if (events && wss && response.headers.has(UPGRADE_MARKER)) {
        wss.handleUpgrade(req, socket, head, (ws) => {
            wss.emit?.("connection", ws, req);
            attachNodeSocket(events, ws);
        });
        return;
    }
    const res = respond();
    try {
        await writeResponse(res, response);
    } catch (err) {
        if (!controller.signal.aborted) writeFailure(res, err);
    }
}

// app.fetch を通す道。開発モードのアプリと、app.fetch を包んだものはこちら
async function serveWithFetch(app: FetchApp, req: IncomingMessage, res: ServerResponse, cap: BodyCap | undefined) {
    // レスポンスを送り終える前に接続が切れたら、アプリに c.req.signal で知らせる
    const controller = new AbortController();
    res.once("close", () => {
        if (!res.writableFinished) controller.abort();
    });

    let request: Request;
    try {
        request = toRequest(req, controller.signal, cap);
    } catch {
        res.statusCode = 400;
        res.end("400 Bad Request");
        return;
    }

    try {
        const response = await app.fetch(request, connectionInfo(req));
        // 上限を超えていたら、ハンドラーがエラーを握りつぶしていても 413 にする
        if (cap?.exceeded) return tooLarge(res);
        await writeResponse(res, response);
    } catch (err) {
        if (cap?.exceeded) return tooLarge(res);
        // クライアントが途中で切っただけならエラーではない
        if (!controller.signal.aborted) writeFailure(res, err);
    }
}

// c.req を最初に読んだときに、本物の Request を作る
function lazyRequest(req: IncomingMessage, res: ServerResponse, url: string, cap: BodyCap | undefined, appCap: BodyCap | undefined): LazyRequest {
    return {
        method: req.method!,
        url,
        headers: req.headers,
        hasBody: hasBody(req),
        create() {
            const controller = new AbortController();
            // 読む前に切断されていたら、abort 済みの signal にする
            if (res.destroyed && !res.writableFinished) {
                controller.abort();
            } else {
                res.once("close", () => {
                    if (!res.writableFinished) controller.abort();
                });
            }
            try {
                return toRequest(req, controller.signal, cap, appCap);
            } catch (cause) {
                // Node が通したのに Request にできないもの。Request を先に作っていたときと同じく 400 にする
                throw new HttpError(400, "400 Bad Request", { cause });
            }
        },
    };
}

// Response を作らずに書く。ヘッダーの扱いは c.text() / c.json() と c.finalize() を通したときと同じにする
function writePlain(res: ServerResponse, plain: PlainResponse) {
    res.statusCode = plain.status;
    const own = plain.own;
    const added = plain.added;
    if (added) {
        // 純正のミドルウェアが足したものに、c.finalize() と同じ規則で c.header() の分を重ねる
        own?.forEach((value, key) => {
            if (key === "set-cookie") return;
            if ((key === "content-type" || key === "location") && added.has(key)) return;
            added.set(key, value);
        });
        for (const cookie of own?.getSetCookie() ?? []) added.append("set-cookie", cookie);
        added.forEach((value, key) => {
            if (key !== "set-cookie") res.setHeader(key, value);
        });
        const cookies = added.getSetCookie();
        if (cookies.length > 0) res.setHeader("set-cookie", cookies);
    } else {
        res.setHeader("content-type", plain.type);
        if (own) {
            own.forEach((value, key) => {
                if (key !== "set-cookie" && key !== "content-type") res.setHeader(key, value);
            });
            const cookies = own.getSetCookie();
            if (cookies.length > 0) res.setHeader("set-cookie", cookies);
        }
    }
    res.end(plain.body);
}

// ハンドラーの戻り値を、Response を見る人がいないときの形にする
function answerOf(c: Context<any, any>, value: HandlerResult): Response | PlainResponse {
    return plainOf(c, value) ?? c.toResponse(value);
}

async function respondLazily(core: AppCore, c: Context<any, any>, resolved: Resolved, method: string): Promise<Response | PlainResponse> {
    const fail = (err: unknown) => core.fail(err, c);
    const layers = core.layers(c, resolved);
    // ハンドラーを直接呼ぶ。HEAD の本文を捨てる処理と QUERY の確認は core.inner に任せる(c.req を読む)
    const route = resolved.kind === "route" && method !== "HEAD" && resolved.route.method !== "QUERY" ? resolved.route : null;
    // Response を作らずに答えられるもの: ルートのハンドラーと、既定の 404(app.notFound() で差し替えていないとき)
    // 既定の 404 は c.text("404 Not Found", 404) と同じ形にする(c.header() で設定したものも付く)
    const direct = route
        ? () => route.handler(c.params as Record<string, string>, c)
        : resolved.kind === "notFound" && method !== "HEAD" && core.defaultNotFound()
          ? () => (c.status(404), "404 Not Found")
          : null;
    if (layers.length > 0) {
        // 純正のミドルウェアだけなら、Response を見る人はいない。利用者のものが1つでもあれば、本物の Response を渡す
        if (!direct || !layers.every((layer) => isPlainSafe(layer.mw))) {
            return compose(layers, c, () => core.inner(c, resolved), fail);
        }
        const inner = async () => answerOf(c, await direct());
        return compose(layers, c, inner as unknown as () => Promise<Response>, fail);
    }
    try {
        if (direct) {
            const handled = direct();
            return answerOf(c, handled instanceof Promise ? await handled : handled);
        }
        return await core.inner(c, resolved);
    } catch (err) {
        return fail(err);
    }
}

// URL.canParse(url) と同じ結果を、毎回は解析せずに返す(URL.canParse は 1 リクエストの数 % を使う)
// "/" で始まるパス(origin-form)は、URL の解析で失敗しない。なので失敗するかどうかは、前の
// 「プロトコル://Host」だけで決まる。最後に通った origin を覚えておき、同じなら解析しない
// (Host はたいてい毎回同じ。違う Host が来たら、そのときだけ解析する)
let parsedOrigin = "";
function canParse(url: string, target: string): boolean {
    // absolute-form は、toUrl がそのまま返したもの。毎回確かめる
    if (!target.startsWith("/")) return URL.canParse(url);
    const origin = url.slice(0, url.length - target.length);
    if (origin === parsedOrigin) return true;
    if (!URL.canParse(url)) return false;
    parsedOrigin = origin;
    return true;
}

// Request を作らずに答える道。app.fetch と同じ流れで、c.req を読まれたときだけ Request を作る
async function serveLazily(core: AppCore, req: IncomingMessage, res: ServerResponse, cap: BodyCap | undefined) {
    const method = req.method!;
    let url: string;
    try {
        url = toUrl(req);
        // Request を作らないこともあるので、Request なら投げる URL をここで 400 にする
        if (!canParse(url, req.url ?? "/")) throw new TypeError(`Invalid URL: ${url}`);
    } catch {
        res.statusCode = 400;
        res.end("400 Bad Request");
        return;
    }

    // アプリの本文の既定の上限。本文があるときだけ箱を作り、Request を作るとき(c.req を読んだとき)に使う
    // Content-Length が上限以下なら作らない(Node は宣言より長い本文を受け取らないので、数えなくてよい。src/app.ts と同じ)
    const declared = declaredLength(req.headers["content-length"]);
    const appCap =
        core.maxBodySize !== Infinity && hasBody(req) && (declared === null || declared > core.maxBodySize)
            ? { max: core.maxBodySize, exceeded: false }
            : undefined;
    const c = lazyContext(lazyRequest(req, res, url, cap, appCap), connectionInfo(req));
    // ルートの bodyLimit() / multipart() が、この箱の上限を外せるように結び付ける
    if (appCap) attachBodyCap(c, appCap);
    try {
        const resolved = core.resolve(c, method);
        if (resolved.kind === "route") {
            c.route = resolved.route.path;
            c.params = resolved.params;
        }
        const answer = await respondLazily(core, c, resolved, method);
        // 上限を超えていたら、ハンドラーがエラーを握りつぶしていても 413 にする
        if (cap?.exceeded) return tooLarge(res);
        if (appCap?.exceeded) return await appTooLarge(core, c, res);
        if (answer instanceof PlainResponse) writePlain(res, answer);
        else await writeResponse(res, c.finalize(answer));
    } catch (err) {
        if (cap?.exceeded) return tooLarge(res);
        if (appCap?.exceeded) return await appTooLarge(core, c, res);
        // クライアントが途中で切っただけならエラーではない
        if (!res.destroyed || res.writableFinished) writeFailure(res, err);
    }
}

// hostname: 待ち受けるアドレス。省略すると全部のアドレス(node:http の既定)
/**
 * Serves an app with `node:http` on `options.port` and returns the `http.Server`.
 * It listens on `options.hostname`, or on all network interfaces when it is omitted.
 * Listening starts asynchronously; wait for its `listening` event if you need it.
 *
 * - The client address is passed to `app.fetch` (for `getIp` and the dev dashboard)
 * - If the client disconnects before the response is sent, `c.req.signal` is aborted
 * - CONNECT, TRACE, TRACK and methods Node.js does not know get 501; an invalid `Host` or request target gets 400
 * - If `app.fetch` throws, or the response body fails before anything is sent, the error is logged and 500 is returned
 * - A body that ends after one chunk (a string or JSON) is sent with `Content-Length`; other bodies are streamed as chunks arrive
 * - `c.req` is a real `Request`, created the first time it is read, so a handler that does not read it costs less
 * - `options.maxRequestBodySize` (bytes) limits the request body: over it, the request gets 413. With `Content-Length`
 *   it is refused before reading; without it (chunked) it is counted while read. Without the option, there is no limit
 *   (the default of `node:http`). A negative or non-numeric value throws a `RangeError`
 *
 * Unlike `serve()` from `@senrijs/senri/serve`, it does not read `PORT`, print routes or handle graceful shutdown.
 *
 * @example
 * ```ts
 * import { createApp } from "@senrijs/senri";
 * import { serve } from "@senrijs/senri/node";
 *
 * const app = createApp();
 * app.get("/", () => "hi");
 * const server = serve(app, { port: 3927 });
 * server.once("listening", () => console.log("listening"));
 * ```
 */
export function serve(
    app: FetchApp,
    options: {
        port: number;
        hostname?: string | undefined;
        maxRequestBodySize?: number | undefined;
        webSocketServer?: WebSocketServerLike | undefined;
    },
): Server {
    const core = nodeCoreOf(app);
    const wss = options.webSocketServer;
    // 開発モードのアプリ(createApp() で作り、開発モードなので core を持たない)で、maxPayload が ws の既定のままなら知らせる
    const devApp = !core && typeof (app as { routeList?: unknown }).routeList === "function";
    if (devApp && wss && (wss.options?.maxPayload ?? WS_DEFAULT_MAX_PAYLOAD) === WS_DEFAULT_MAX_PAYLOAD) {
        console.warn(`[senri] ${NODE_MESSAGES[terminalLang()].maxPayload}`);
    }
    const max = checkMaxRequestBodySize(options.maxRequestBodySize);
    const server = createServer((req, res) => {
        if (NOT_IMPLEMENTED.has(req.method ?? "")) {
            res.writeHead(501, { "content-type": "text/plain; charset=utf-8", connection: "close" });
            res.end("501 Not Implemented");
            return;
        }
        // 上限があるときだけ、リクエストごとに数える入れ物を作る
        let cap: BodyCap | undefined;
        if (max !== Infinity && hasBody(req)) {
            // Content-Length があれば、読む前に決める(Node が数字かどうかを確かめている)
            const length = req.headers["content-length"];
            if (length !== undefined && Number(length) > max) return tooLarge(res);
            cap = { max, exceeded: false };
        }
        return core ? serveLazily(core, req, res, cap) : serveWithFetch(app, req, res, cap);
    });

    // Upgrade ヘッダーのあるリクエスト(WebSocket など)。webSocketServer を渡していなくても、アプリには届ける
    // (upgradeWebSocket() のルートなら、開発モードで「webSocketServer を渡して」と分かるように)
    server.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => void serveUpgrade(app, req, socket, head, wss));

    // CONNECT は request ではなく connect イベントで来る(聞いていないと、何も返さずに切ってしまう)
    server.on("connect", (_req, socket: Duplex) => notImplemented(socket));
    // Node の HTTP パーサーが知らないメソッドは、アプリに届く前にエラーになる。既定の 400 ではなく 501 にする
    server.on("clientError", (err: NodeJS.ErrnoException, socket: Duplex) => {
        if (!socket.writable) return socket.destroy();
        // ほかは Node の既定と同じ status にする(リスナーを付けると、既定の処理は動かなくなる)
        const status =
            err.code === "HPE_INVALID_METHOD"
                ? "501 Not Implemented"
                : err.code === "HPE_HEADER_OVERFLOW"
                  ? "431 Request Header Fields Too Large"
                  : err.code === "HPE_CHUNK_EXTENSIONS_OVERFLOW"
                    ? "413 Payload Too Large"
                    : err.code === "ERR_HTTP_REQUEST_TIMEOUT"
                      ? "408 Request Timeout"
                      : "400 Bad Request";
        if (status.startsWith("501")) return notImplemented(socket);
        socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`);
    });

    server.listen(options.port, options.hostname);
    return server;
}
