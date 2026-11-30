// 型だけのテスト。bun test では実行せず、bun check(bun run typecheck)で確かめる
// 「ts-expect-error」のコメントは、次の行が型エラーになることを期待する。エラーにならなければ、そちらがエラーになる
import { type } from "arktype";
import { client, type ClientData, type ClientResultOf, type SuccessStatus } from "../src/client.ts";
import { request, testClient } from "../src/testing.ts";
import * as v from "valibot";
import { z } from "zod";
import {
    createApp,
    defineRoutes,
    endpoint,
    mergeRoutes,
    logger,
    type Context,
    type ExecutionContext,
    type Middleware,
    type RedirectStatus,
    type StandardSchemaV1,
    type RouteTable,
    type TypedResponse,
} from "../src/index.ts";

const app = createApp();

// --- ハンドラーの戻り値(項目13) ---

// 関数を返す(呼び忘れ)のは型エラー
// @ts-expect-error
app.get("/fn", () => () => 1);
// async でも同じ
// @ts-expect-error
app.get("/fn-async", async () => () => 1);

// これらは返してよい
app.get("/text", () => "text");
app.get("/json", () => ({ a: 1 }));
app.get("/array", () => [1, 2, 3]);
app.get("/blob", () => new Blob(["x"]));
app.get("/bytes", () => new Uint8Array([1, 2]));
app.get("/stream", () => new ReadableStream());
app.get("/form", () => new FormData());
app.get("/search", () => new URLSearchParams({ q: "x" }));
app.get("/async-json", async () => ({ a: 1 }));

// --- レスポンスのヘルパー ---

// c.redirect() の status は5つだけ
app.get("/r1", (_, c) => c.redirect("/x"));
app.get("/r2", (_, c) => c.redirect("/x", 301));
app.get("/r3", (_, c) => c.redirect("/x", 302));
app.get("/r4", (_, c) => c.redirect("/x", 303));
app.get("/r5", (_, c) => c.redirect("/x", 307));
app.get("/r6", (_, c) => c.redirect("/x", 308));
const redirectStatus: RedirectStatus = 301;
app.get("/r7", (_, c) => c.redirect("/x", redirectStatus));
// @ts-expect-error リダイレクトの status ではない
app.get("/r8", (_, c) => c.redirect("/x", 200));
// @ts-expect-error 304 はリダイレクトではない
app.get("/r9", (_, c) => c.redirect("/x", 304));
// @ts-expect-error ただの number は渡せない
app.get("/r10", (_, c) => c.redirect("/x", 300 + 2));
// @ts-expect-error location は文字列
app.get("/r11", (_, c) => c.redirect(new URL("http://localhost/")));

app.get("/h1", (_, c) => c.html("<p/>"));
app.get("/h2", (_, c) => c.html("<p/>", 404));
// @ts-expect-error body は文字列
app.get("/h3", (_, c) => c.html(new Uint8Array([1])));

// --- c.notFound() ---

const stock = new Map<string, { name: string }>();

// 標準の書き方は return c.notFound()。そのあとは undefined が消える
app.get("/nf1/:id", ({ id }, c) => {
    const item = stock.get(id);
    if (!item) return c.notFound();
    return item.name;
});
app.get("/nf2", (_, c) => c.notFound());
app.get("/nf3", async (_, c) => c.notFound());
app.get("/nf4/:id", ({ id }, c) => {
    const item = stock.get(id);
    if (!item) throw c.notFound();
    return item.name;
});
app.use((c, next) => {
    if (c.path === "/hidden") return c.notFound();
    return next();
});

// 戻り値は never
function notFoundIsNever(c: Context) {
    const value: never = c.notFound();
    return value;
}
void notFoundIsNever;

// TypeScript の制限: c に型を明示していないと(ふつうの書き方)、c.notFound() だけでは「止まる」と扱われない
// never の呼び出しで処理の流れが変わるのは、呼び出す先の名前すべてに型の明示があるときだけ。Senri の側では直せない
app.get("/nf5/:id", ({ id }, c) => {
    const item = stock.get(id);
    if (!item) c.notFound();
    // @ts-expect-error item が undefined のままになる
    return item.name;
});
// @ts-expect-error 最後まで流れるとみなされて、戻り値が void になる
app.get("/nf6", (_, c) => {
    c.notFound();
});
// @ts-expect-error async でも同じ
app.get("/nf7", async (_, c) => {
    c.notFound();
});

// --- ワイルドカード ---

// 残りのパスは "*" で、string として受け取れる
app.get("/w1/*", ({ "*": rest }) => {
    const value: string = rest;
    return value;
});
app.get("/w2/:id/*", ({ id, "*": rest }) => `${id} ${rest}`);
app.get("/*", (params) => params["*"]);
app.on(["GET", "POST"], "/w3/*", ({ "*": rest }) => rest);
app.routes({ "GET /w4/*": ({ "*": rest }) => rest });

const wildRouter = createRouter("/w5/:id");
wildRouter.get("/*", ({ id, "*": rest }) => `${id} ${rest}`);
wildRouter.get("*", ({ "*": rest }) => rest);

// ワイルドカードがなければ読めない
// @ts-expect-error
app.get("/w6", ({ "*": rest }) => rest);
// @ts-expect-error
app.get("/w7/:id", ({ "*": rest }) => rest);

// スキーマを渡せば、その型になる
const wildSchema: StandardSchemaV1<unknown, { "*": string; n: number }> = {
    "~standard": { version: 1, vendor: "test", validate: () => ({ value: { "*": "a", n: 1 } }) },
};
app.get("/w8/:n/*", { params: wildSchema }, ({ n, "*": rest }) => `${n + 1} ${rest}`);

// 途中の * は型では止めない(登録時のエラーになる。test/wildcard.test.ts)
const midWildcard = () => app.get("/w9/*/c", ({ "*": rest }) => rest);
void midWildcard;

// c に型を明示すれば、c.notFound() だけでも「止まる」と扱われる
app.get("/nf8/:id", ({ id }, c: Context) => {
    const item = stock.get(id);
    if (!item) c.notFound();
    return item.name;
});
app.get("/nf9", (_, c: Context) => {
    c.notFound();
});

// 絞り込みが要らなければ、c.notFound() だけでも問題ない
app.get("/nf10/:id", ({ id }, c) => {
    if (!stock.has(id)) c.notFound();
    return "ok";
});
app.use((c, next) => {
    if (c.path === "/hidden") c.notFound();
    return next();
});
app.use((c) => {
    c.notFound();
});

// --- app.routes() のテーブル形式(項目14) ---

app.routes({
    // キーのパスから、パラメーターが推論される
    "GET /u/:id": ({ id }) => id,
    "POST /u/:id/posts/:postId": ({ id, postId }) => `${id} ${postId}`,
    "GET /plain": () => "ok",
});

app.routes({
    // @ts-expect-error パスにないパラメーターは使えない
    "GET /v/:id": ({ nope }) => nope,
});

app.routes({
    // @ts-expect-error メソッドとパスの間にスペースがない
    "GET/hello": () => "x",
});

// --- パスパラメーターの推論(項目15) ---

// 静的セグメントの途中にある ":" はパラメーターではない(実行時と同じ)
app.get("/time/12:00", (p) => {
    // @ts-expect-error "00" というパラメーターはない
    p["00"];
    return "ok";
});

// パスが string 型(リテラルでない)なら、どんな名前でも string として読める
const dynamicPath: string = "/dyn/:id";
app.get(dynamicPath, (p) => {
    const id: string | undefined = p.id;
    return id ?? "none";
});

// 末尾スラッシュがあっても推論できる
app.get("/trailing/:id/", ({ id }) => id);

// --- c.set / c.get(項目19) ---

type User = { name: string };
const typed = createApp<{ user: User; requestId: string }>();

// 汎用のミドルウェア(logger など)はそのまま使える
typed.use(logger());
typed.use((c, next) => {
    c.set("user", { name: "yahari" });
    return next();
});
typed.use((c, next) => {
    // @ts-expect-error 型が違う
    c.set("user", 1);
    return next();
});
typed.use((c, next) => {
    // @ts-expect-error 知らないキー
    c.set("nope", 1);
    return next();
});
typed.get("/me", (_, c) => {
    // 入っていないこともあるので undefined がつく
    const user: User | undefined = c.get("user");
    return user?.name ?? "anonymous";
});

// interface で書いても使える
interface Vars {
    user: User;
}
const withInterface = createApp<Vars>();
withInterface.use(logger());
withInterface.get("/me", (_, c) => c.get("user")?.name ?? "anonymous");

// 外で定義したミドルウェアも使える
const standalone: Middleware = (_c, next) => next();
typed.use(standalone);

// --- ルートのグループ化 ---

import { createRouter } from "../src/index.ts";

const usersRouter = createRouter("/users/:id");
// プレフィックスのパラメーターも推論される
usersRouter.get("/posts/:postId", ({ id, postId }) => `${id}${postId}`);
// @ts-expect-error プレフィックスにもパスにもないパラメーター
usersRouter.get("/", ({ nope }) => nope);
app.route(usersRouter);

// --- app.on / head / options ---

app.on("QUERY", "/q/:id", ({ id }) => id);
app.on(["GET", "POST"], "/multi/:id", ({ id }) => id);
// @ts-expect-error パスにないパラメーター
app.on("PROPFIND", "/dav/:name", ({ nope }) => nope);
app.head("/h/:id", ({ id }) => id);
app.options("/o/:id", ({ id }) => id);
usersRouter.on("QUERY", "/search", ({ id }) => id);
// 別のアプリをプレフィックス付きでつなぐ(中のハンドラーでは、プレフィックスのパラメーターに型は付かない)
const subApp = createApp();
// c.params から読む
subApp.get("/posts", (_, c) => c.params.id ?? "none");
app.route("/users/:id", subApp);
// @ts-expect-error プレフィックスなしでアプリは渡せない
app.route(subApp);

// --- Cloudflare Workers(c.env / c.executionCtx) ---

type Env = { GREETING: string; COUNT: number };
const worker = createApp<{ Bindings: Env; Variables: { user: string } }>();
worker.use(async (c, next) => {
    c.set("user", c.env.GREETING);
    // @ts-expect-error Variables にない名前
    c.set("nope", 1);
    return next();
});
worker.get("/", (_, c) => {
    const greeting: string = c.env.GREETING;
    const count: number = c.env.COUNT;
    // @ts-expect-error Bindings にない名前
    c.env.MISSING;
    const user: string | undefined = c.get("user");
    c.executionCtx.waitUntil(Promise.resolve());
    return `${greeting} ${count} ${user}`;
});
// export default app で、Workers の ExportedHandler の fetch(req, env, ctx) として渡せる
const exported: { fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> } = worker;
void exported;

// Bindings だけ指定したときは、変数は今までどおり何でも入れられる
const onlyBindings = createApp<{ Bindings: Env }>();
onlyBindings.get("/", (_, c) => {
    c.set("anything", 1);
    return c.env.GREETING;
});

// 以前からの書き方(変数の型だけ)はそのまま使える。c.env は分からないので unknown
const varsOnly = createApp<{ user: string }>();
varsOnly.get("/", (_, c) => {
    c.set("user", "a");
    // @ts-expect-error env の中身は分からない
    c.env.GREETING;
    return c.get("user") ?? "";
});

// --- Standard Schema によるバリデーション ---

const zBody = z.object({ name: z.string(), age: z.number() });
app.post("/v/:id", { params: z.object({ id: z.coerce.number() }), body: zBody }, ({ id }, c) => {
    // params のスキーマの変換後の型
    const n: number = id;
    const body: { name: string; age: number } = c.valid("body");
    // @ts-expect-error query のスキーマは渡していない
    c.valid("query");
    return { n, body };
});
// params のスキーマがなければ、今までどおりパスから取り出した型
app.post("/v2/:slug", { query: v.object({ q: v.string() }) }, ({ slug }, c) => {
    const s: string = slug;
    const q: string = c.valid("query").q;
    return s + q;
});
// @ts-expect-error params のスキーマがなければ、パスにないパラメーターは型エラー
app.post("/v2b/:slug", { query: v.object({ q: v.string() }) }, ({ nope }) => nope);
app.put("/v3", { body: type({ ok: "boolean" }) }, (_, c) => {
    const ok: boolean = c.valid("body").ok;
    return { ok };
});
app.on("QUERY", "/v4", { body: zBody }, (_, c) => c.valid("body").name);
usersRouter.post("/v5", { body: zBody }, ({ id }, c) => `${id} ${c.valid("body").age}`);
// スキーマのないルートでは c.valid は何も読めない
app.get("/v6", (_, c) => {
    // @ts-expect-error スキーマを渡していない
    c.valid("body");
    return "x";
});

// --- defineRoutes() / endpoint() / mergeRoutes() ---

// 型が同じかを確かめる(違えば、代入の行がエラーになる)
type Same<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
const same = <A, B>(ok: Same<A, B>) => ok;

const userSchema = z.object({ name: z.string() });
const idSchema = z.object({ id: z.coerce.number() });

const table = defineRoutes({
    // キーのパスから、パラメーターが推論される
    "GET /users/:id": ({ id }) => ({ id, upper: id.toUpperCase() }),
    // スキーマ付き: c.valid() に型が付く
    "POST /users": endpoint({ body: userSchema }, (_, c) => ({ created: c.valid("body").name })),
    // params のスキーマがあれば、その出力の型
    "GET /items/:id": endpoint({ params: idSchema }, ({ id }) => ({ next: id + 1 })),
    "GET /text": () => "hi",
});
// キーと、ハンドラーの戻り値の型が残る
same<keyof typeof table, "GET /users/:id" | "POST /users" | "GET /items/:id" | "GET /text">(true);
same<ReturnType<(typeof table)["GET /users/:id"]>, { id: string; upper: string }>(true);
same<ReturnType<(typeof table)["POST /users"]["handler"]>, { created: string }>(true);
same<ReturnType<(typeof table)["GET /items/:id"]["handler"]>, { next: number }>(true);

// 前置きは 2 段。前置きのパラメーターも、中のハンドラーで型が付く
const orgs = defineRoutes("/orgs/:orgId")({
    "GET /": ({ orgId }) => orgId,
    "GET /members/:memberId": ({ orgId, memberId }) => ({ orgId, memberId }),
    "POST /members": endpoint({ body: userSchema }, ({ orgId }, c) => `${orgId} ${c.valid("body").name}`),
});
same<keyof typeof orgs, "GET /orgs/:orgId" | "GET /orgs/:orgId/members/:memberId" | "POST /orgs/:orgId/members">(true);

// mergeRoutes() の型は、表を合わせたもの
const merged = mergeRoutes(table, orgs);
same<keyof typeof merged, keyof typeof table | keyof typeof orgs>(true);

// app.routes() に渡せる
app.routes(table);
app.routes(merged);

// c.get() の型は、前置きと一緒にアプリの型を渡すと付く
const admin = defineRoutes<"/admin", { user: { name: string } }>("/admin")({
    "GET /me": (_, c) => c.get("user")?.name ?? "",
});
same<ReturnType<(typeof admin)["GET /admin/me"]>, string>(true);

defineRoutes({
    // @ts-expect-error パスにないパラメーターは使えない
    "GET /x/:id": ({ nope }) => nope,
});
defineRoutes("/orgs/:orgId")({
    // @ts-expect-error 前置きにないパラメーターは使えない
    "GET /x": ({ teamId }) => teamId,
});
// @ts-expect-error メソッドとパスの間にスペースがない(エラーは呼び出しの行に出る)
defineRoutes({
    "GET/x": () => "x",
});
defineRoutes({
    // @ts-expect-error スキーマを渡していないものは c.valid() で読めない
    "POST /x": endpoint({ body: userSchema }, (_, c) => c.valid("query")),
});
// @ts-expect-error 関数を返す(呼び忘れ)のは型エラー(エラーは呼び出しの行に出る)
defineRoutes({
    "GET /fn": () => () => 1,
});

// --- ルートごとのミドルウェア(use) ---

declare const authUser: Middleware<{ user: { name: string } }>;
declare const withTenant: Middleware<{ tenant: string }>;

// endpoint() の use: ミドルウェアが c.set() する変数に、型が付く
const withUse = defineRoutes({
    "GET /me": endpoint({ use: [authUser] }, (_, c) => c.get("user")?.name ?? ""),
    // use とスキーマを一緒に
    "POST /posts": endpoint({ use: [authUser, withTenant], body: userSchema }, (_, c) => ({
        by: c.get("user")?.name ?? "",
        tenant: c.get("tenant") ?? "",
        title: c.valid("body").name,
    })),
});
same<ReturnType<(typeof withUse)["GET /me"]["handler"]>, string>(true);
same<ReturnType<(typeof withUse)["POST /posts"]["handler"]>, { by: string; tenant: string; title: string }>(true);

// 表の use: 表の全部のルートで、変数に型が付く。ハンドラーだけの値も endpoint() の形になる
const adminTable = defineRoutes("/admin", { use: [authUser] })({
    "GET /me": (_, c) => c.get("user")?.name ?? "",
    "GET /tenant": endpoint({ use: [withTenant] }, (_, c) => `${c.get("user")?.name} ${c.get("tenant")}`),
});
same<keyof typeof adminTable, "GET /admin/me" | "GET /admin/tenant">(true);
same<ReturnType<(typeof adminTable)["GET /admin/me"]["handler"]>, string>(true);
app.routes(adminTable);

// 型を決めていないミドルウェア(logger() など)を並べても、型は壊れない
defineRoutes({ "GET /log": endpoint({ use: [logger()] }, () => "ok") });

// --- 型付きクライアント(@senrijs/senri/client) ---

const clientRoutes = defineRoutes({
    "GET /users/:id": ({ id }) => ({ id, at: new Date(), tags: new Set<string>(), note: undefined as string | undefined, skip: () => 1 }),
    "POST /users": endpoint({ body: userSchema, query: z.object({ dry: z.string().optional() }) }, (_, c) => ({ created: c.valid("body").name })),
    "GET /text": () => "hi",
    "GET /bytes": () => new Uint8Array([1]),
    "GET /raw": () => new Response("x"),
    "GET /async": async () => [1, 2] as const,
});
const typedApi = client<typeof clientRoutes>("https://example.com");

async function clientTypes() {
    const user = await typedApi("GET /users/:id", { params: { id: "1" } });
    if (user.ok) {
        // JSON にしたあとの形: Date → string、Set → {}、undefined になりうるものは省略可能、関数は消える
        same<typeof user.data, { id: string; at: string; tags: {}; note?: string }>(true);
    } else {
        same<typeof user.error, unknown>(true);
    }
    same<Awaited<ReturnType<typeof typedApi<"GET /text">>>, ClientResultOf<typeof clientRoutes, "GET /text">>(true);
    same<ClientData<typeof clientRoutes, "GET /bytes">, Blob>(true);
    same<ClientData<typeof clientRoutes, "GET /raw">, unknown>(true);
    same<ClientData<typeof clientRoutes, "GET /async">, readonly [1, 2]>(true);

    // 何も要らないルートは、2 つ目の引数を省ける
    await typedApi("GET /text");
    // ボディはスキーマの入力の型。クエリもスキーマがあればその型
    await typedApi("POST /users", { body: { name: "a" }, query: { dry: "1" } });
    // パラメーターは数でもよい(文字列にして送る)
    await typedApi("GET /users/:id", { params: { id: 1 } });

    // @ts-expect-error パラメーターが要るルートは、省けない
    await typedApi("GET /users/:id");
    // @ts-expect-error パラメーターの名前違い
    await typedApi("GET /users/:id", { params: { userId: "1" } });
    // @ts-expect-error ボディのスキーマがあるルートは、ボディを省けない
    await typedApi("POST /users", {});
    // @ts-expect-error ボディの型が違う
    await typedApi("POST /users", { body: { name: 1 } });
    // @ts-expect-error 表にないルート
    await typedApi("GET /nope");
}
void clientTypes;

// --- テスト用ヘルパー(@senrijs/senri/testing) ---

async function testingTypes() {
    // testClient は、型付きクライアントと同じ型
    const t = testClient<typeof clientRoutes>(app, { cookies: true, ip: "10.0.0.1" });
    const res = await t("GET /users/:id", { params: { id: "1" } });
    if (res.ok) same<typeof res.data.id, string>(true);
    // @ts-expect-error 表にないルート
    await t("GET /nope");
    // request は Response を返す
    same<Awaited<ReturnType<typeof request>>, Response>(true);
}
void testingTypes;

// --- OpenAPI 用の項目(endpoint の response / responses / bodyType / openapi) ---

defineRoutes({
    "GET /doc/:id": endpoint(
        { response: userSchema, responses: { 404: userSchema }, bodyType: "json", openapi: { summary: "s", tags: ["t"], security: [{ bearer: [] }] } },
        ({ id }) => ({ name: id }),
    ),
});
defineRoutes({
    // @ts-expect-error bodyType は "json" か "form"
    "POST /doc": endpoint({ bodyType: "xml" }, () => "x"),
});
defineRoutes({
    // @ts-expect-error openapi の項目の型が違う
    "GET /doc2": endpoint({ openapi: { tags: "t" } }, () => "x"),
});

// --- status ごとの型(c.json(body, status) と endpoint({ response, responses })) ---

const notFound = z.object({ message: z.string() });
const statusRoutes = defineRoutes({
    // 成功はふつうに返し、見つからなければ c.json(..., 404)
    "GET /s/users/:id": ({ id }, c) => (id === "0" ? c.json({ message: "not found" }, 404) : { id, at: new Date() }),
    // c.text(..., 400) はテキストの error。c.json(..., 201) は成功に入る
    "POST /s/users": (_, c) => (Math.random() > 0.5 ? c.text("bad", 400) : c.json({ created: true }, 201)),
    // response / responses のスキーマ。data はスキーマの出力の型(ハンドラーの戻り値より優先)
    "GET /s/items/:id": endpoint({ response: z.object({ name: z.string() }), responses: { 404: notFound } }, () => ({ name: "a" })),
    // status を書かない c.json() は 200 として成功
    "GET /s/plain": (_, c) => c.json({ ok: 1 }),
});
const statusApi = client<typeof statusRoutes>("https://example.com");

async function statusTypes() {
    const user = await statusApi("GET /s/users/:id", { params: { id: "1" } });
    if (user.ok) {
        same<typeof user.data, { id: string; at: string }>(true);
    } else if (user.status === 404) {
        // 404 は notFound ハンドラーの本文(N)でも返りうるので、client<Api, { notFound: N }> を書かないと unknown(#162)
        same<typeof user.error, unknown>(true);
    } else {
        // 書いていない status(onError・ミドルウェア)は unknown
        same<typeof user.error, unknown>(true);
    }

    const created = await statusApi("POST /s/users");
    if (created.ok) same<typeof created.data, { created: boolean }>(true);
    else if (created.status === 400) same<typeof created.error, string>(true);

    const item = await statusApi("GET /s/items/:id", { params: { id: "1" } });
    if (item.ok) same<typeof item.data, { name: string }>(true);
    else if (item.status === 404) same<typeof item.error, unknown>(true);

    const plain = await statusApi("GET /s/plain");
    if (plain.ok) same<typeof plain.data, { ok: number }>(true);

    // ok の status は 2xx の型
    if (user.ok) same<typeof user.status, SuccessStatus>(true);
}
void statusTypes;

// フレームワークが自分で返す 404 と 413(#162)。本文の型は、サーバーについて書いたもの(error = onError、notFound = notFound ハンドラー)
type Problem = { type: string; title: string };
const knownApi = client<typeof statusRoutes, { error: Problem; notFound: string }>("https://example.com");
const onlyErrorApi = client<typeof statusRoutes, { error: Problem }>("https://example.com");
async function frameworkStatuses() {
    // 404: ルートが宣言した本文に、notFound ハンドラーの本文(N)と onError の本文(E)が加わる
    const user = await knownApi("GET /s/users/:id", { params: { id: "1" } });
    if (!user.ok && user.status === 404) same<typeof user.error, { message: string } | string | Problem>(true);
    // 宣言のないルートでも 404 は N | E
    const plain = await knownApi("GET /s/plain");
    if (!plain.ok && plain.status === 404) same<typeof plain.error, string | Problem>(true);
    // 413: 本文を読みうるルート(GET と HEAD 以外)だけ。本文は onError(E)
    const created = await knownApi("POST /s/users");
    if (!created.ok && created.status === 413) same<typeof created.error, Problem>(true);
    // GET には 413 の型付きの枝がない(error は unknown)
    if (!plain.ok && plain.status === 413) same<typeof plain.error, unknown>(true);
    // notFound を書かなければ、404 は unknown(N が分からないので、型を付けると嘘になる)
    const partial = await onlyErrorApi("GET /s/plain");
    if (!partial.ok && partial.status === 404) same<typeof partial.error, unknown>(true);
    // 書いていない status は今までどおり unknown
    if (!created.ok && created.status === 500) same<typeof created.error, unknown>(true);
    // 413 を書かなければ unknown
    const bare = await statusApi("POST /s/users");
    if (!bare.ok && bare.status === 413) same<typeof bare.error, unknown>(true);
    // status を絞らなければ、error はどの枝の本文の和になる
    if (!created.ok) {
        const e: unknown = created.error;
        void e;
    }
}
void frameworkStatuses;

// status を省いた c.json() / c.text() は、戻り値の型を書いても 200 のまま(実行時も 200。#144)
{
    // @ts-expect-error 型は 404 なのに実行時は 200、にはならない
    const j = (c: Context): TypedResponse<{ a: number }, 404> => c.json({ a: 1 });
    // @ts-expect-error text も同じ
    const t = (c: Context): TypedResponse<string, 404, "text"> => c.text("x");
    // 200 のときと、status を書いたときは通る
    const j200 = (c: Context): TypedResponse<{ a: number }, 200> => c.json({ a: 1 });
    const j404 = (c: Context): TypedResponse<{ a: number }, 404> => c.json({ a: 1 }, 404);
    const t404 = (c: Context): TypedResponse<string, 404, "text"> => c.text("x", 404);
    // 結果ごとの応答の型を書いた共通の関数: 本文と status の組が違えば型エラー
    // (戻り値の型が和のときは、本文の文字列が string に広がるので as const を付ける)
    type Res = TypedResponse<{ id: string }, 200> | TypedResponse<{ error: "not_found" }, 404>;
    const send = (c: Context, found: boolean): Res => (found ? c.json({ id: "1" }, 200) : c.json({ error: "not_found" as const }, 404));
    // @ts-expect-error 404 の本文を 200 で返している
    const wrong = (c: Context, found: boolean): Res => (found ? c.json({ id: "1" }, 200) : c.json({ error: "not_found" as const }, 200));
    // status を number で渡すと、number のまま(今までどおり)
    const n = (c: Context, s: number) => c.json({ a: 1 }, s);
    same<ReturnType<typeof n>, TypedResponse<{ a: number }, number>>(true);
    void [j, t, j200, j404, t404, send, wrong];
}

// c.json() / c.text() の戻り値は Response としても使える
app.get("/s/as-response", (_, c) => {
    const res: Response = c.json({ a: 1 }, 404);
    return res;
});

// RouteTable は表の形(0.3.0)。型を書くときは、表の型を渡す
const inlineTable = { "GET /rt/:id": ({ id }: { id: string }) => id } as const;
const checked: RouteTable<typeof inlineTable> = inlineTable;
void checked;

// --- パスの値を整数として読む(#142) ---
{
    const app = createApp();
    // { id: "uint" } の名前だけ number。ほかは文字列のまま
    app.get("/users/:uid/notes/:id", { params: { id: "uint" } }, ({ uid, id }) => {
        const n: number = id;
        const s: string = uid;
        // @ts-expect-error id は number
        const t: string = id;
        return { n, s, t };
    });
    // パスにない名前は型エラー
    // @ts-expect-error
    app.get("/notes/:id", { params: { nid: "int" } }, () => "x");
    // "int" / "uint" 以外は型エラー
    // @ts-expect-error
    app.get("/notes/:id", { params: { id: "number" } }, () => "x");
    // query のスキーマと一緒に
    app.get("/q/:id", { params: { id: "int" }, query: z.object({ q: z.string() }) }, ({ id }, c) => {
        const n: number = id;
        const q: string = c.valid("query").q;
        return { n, q };
    });
    // app.on と endpoint()
    app.on(["PUT"], "/on/:id", { params: { id: "uint" } }, ({ id }) => {
        const n: number = id;
        return { n };
    });
    defineRoutes({
        "GET /e/:id": endpoint({ params: { id: "uint" } }, ({ id }) => {
            const n: number = id;
            return { n };
        }),
    });
}
{
    const router = createRouter("/r142/:uid");
    router.get("/notes/:id", { params: { uid: "uint", id: "int" } }, ({ uid, id }) => {
        const n: number = uid + id;
        return { n };
    });
    // @ts-expect-error プレフィックスにもパスにもない名前
    router.get("/notes/:id", { params: { x: "int" } }, () => "x");
}

// --- ミドルウェアの宣言を、ルートの c とクライアントに届ける(#140・#141・#155) ---

import { bodyLimit, HttpError, rateLimit, requestId, timeout, type MiddlewareErrors, type MiddlewareProvides } from "../src/index.ts";
import { jwt } from "../src/jwt.ts";
import { getCookie } from "../src/cookie.ts";

type TUser = { id: string; name: string };
// vars: 必ず入れる変数。errors: 投げうる状態コード
const requireUser: Middleware<{}, { vars: { user: TUser }; errors: 401 }> = async (c, next) => {
    // 中では、set の前なので undefined が付く
    { const got = c.get("user"); same<typeof got, TUser | undefined>(true); }
    c.set("user", { id: "1", name: "a" });
    return next();
};
// 読むだけのミドルウェア(これまでの書き方)。use に入れても、undefined は消えない
declare const readsUser: Middleware<{ user: TUser }, { errors: 403 }>;

same<MiddlewareProvides<[typeof requireUser, typeof readsUser]>, { user: TUser }>(true);
same<MiddlewareErrors<[typeof requireUser, typeof readsUser]>, 401 | 403>(true);

// app.get の use: 宣言した変数は undefined なし
{
    const a = createApp();
    a.get("/me", { use: [requireUser] }, (_, c) => {
        { const got = c.get("user"); same<typeof got, TUser>(true); }
        return c.get("user").name;
    });
    // 読むだけのものは undefined が付く
    a.get("/reads", { use: [readsUser] }, (_, c) => {
        { const got = c.get("user"); same<typeof got, TUser | undefined>(true); }
        return "x";
    });
    // use がなければ、アプリの型にない変数は読めない
    // @ts-expect-error
    a.get("/none", (_, c) => c.get("user"));
    // スキーマと一緒に
    a.post("/posts", { use: [requireUser], body: z.object({ title: z.string() }) }, (_, c) => ({
        by: c.get("user").name,
        title: c.valid("body").title,
    }));
    // app.on も同じ
    a.on(["PUT"], "/on", { use: [requireUser] }, (_, c) => c.get("user").name);
}

// アプリの型にある変数は、use がなければ今までどおり undefined が付く。use で宣言されていれば消える
{
    const a = createApp<{ user: TUser; other: number }>();
    a.get("/a", (_, c) => {
        { const got = c.get("user"); same<typeof got, TUser | undefined>(true); }
        return "a";
    });
    a.get("/b", { use: [requireUser] }, (_, c) => {
        { const got = c.get("user"); same<typeof got, TUser>(true); }
        { const got = c.get("other"); same<typeof got, number | undefined>(true); }
        return "b";
    });
    // { Bindings, Variables } の形でも
    const w = createApp<{ Bindings: { KV: string }; Variables: { other: number } }>();
    w.get("/w", { use: [requireUser] }, (_, c) => {
        const kv: string = c.env.KV;
        { const got = c.get("user"); same<typeof got, TUser>(true); }
        return kv;
    });
}

// endpoint() と defineRoutes(prefix, { use })
{
    const t = defineRoutes("/admin", { use: [requireUser] })({
        "GET /me": (_, c) => c.get("user").name,
        "GET /e": endpoint({ query: z.object({ q: z.string() }) }, (_, c) => `${c.get("user").name} ${c.valid("query").q}`),
        "GET /own": endpoint({ use: [readsUser] }, (_, c) => c.get("user").name),
    });
    same<ReturnType<(typeof t)["GET /admin/me"]["handler"]>, string>(true);
    // 表の use は、endpoint の型にも入る(実行時と同じ順番)
    same<MiddlewareErrors<(typeof t)["GET /admin/e"]["schemas"]["use"]>, 401>(true);
    same<MiddlewareErrors<(typeof t)["GET /admin/own"]["schemas"]["use"]>, 401 | 403>(true);
    defineRoutes({ "GET /x": endpoint({ use: [requireUser] }, (_, c) => c.get("user").name) });
}

// createRouter(prefix, { use })
{
    const r = createRouter("/admin/:org", { use: [requireUser] });
    r.get("/me", ({ org }, c) => `${org} ${c.get("user").name}`);
    r.post("/p", { body: z.object({ a: z.string() }) }, (_, c) => c.get("user").name + c.valid("body").a);
    const plain = createRouter("/plain");
    // @ts-expect-error use がなければ読めない
    plain.get("/me", (_, c) => c.get("user"));
    const a = createApp();
    a.route(r);
    a.route(plain);
}

// #155: params のスキーマで変換したら、c.params の型も変換後
{
    const a = createApp();
    a.get("/notes/:id", { params: z.object({ id: z.coerce.number() }) }, (params, c) => {
        same<typeof c.params, { id: number }>(true);
        same<typeof params, { id: number }>(true);
        // @ts-expect-error 数なので文字列のメソッドはない
        c.params.id.toUpperCase();
        return "x";
    });
    // "int" では、c.params は文字列のまま(実行時と同じ)
    a.get("/n/:id", { params: { id: "int" } }, (params, c) => {
        same<typeof params, { id: number }>(true);
        same<typeof c.params, Record<string, string>>(true);
        return "x";
    });
    // スキーマがなければ、今までどおり
    a.get("/s/:id", (_, c) => {
        same<typeof c.params, Record<string, string>>(true);
        return "x";
    });
    defineRoutes({
        "GET /d/:id": endpoint({ params: z.object({ id: z.coerce.number() }) }, (_, c) => {
            same<typeof c.params, { id: number }>(true);
            return "x";
        }),
    });
}

// ルートの c は、引数なしの Context を受ける関数に渡せる(params を文字列以外に変換したときだけは渡せない)
{
    const helper = (c: Context) => c.path;
    const a = createApp();
    a.get("/h1", { use: [requireUser] }, (_, c) => helper(c));
    a.get("/h2", { query: z.object({ q: z.string() }) }, (_, c) => helper(c));
    a.get("/h3/:id", { params: z.object({ id: z.string() }) }, (_, c) => helper(c));
    // @ts-expect-error c.params.id は数なので、Record<string, string> を前提にした関数には渡せない
    a.get("/h4/:id", { params: z.object({ id: z.coerce.number() }) }, (_, c) => helper(c));
    // Senri の補助関数は、どのルートの c でも受ける
    a.get("/h5/:id", { params: z.object({ id: z.coerce.number() }) }, (_, c) => getCookie(c, "a") ?? "");
}

// 標準ミドルウェアの宣言
{
    same<MiddlewareErrors<[ReturnType<typeof rateLimit>]>, 429>(true);
    same<MiddlewareErrors<[ReturnType<typeof bodyLimit>]>, 400 | 413>(true);
    const t504 = timeout(1000);
    same<MiddlewareErrors<[typeof t504]>, 504>(true);
    const t503 = timeout(1000, { status: 503 });
    same<MiddlewareErrors<[typeof t503]>, 503>(true);
    // status を省いたら 504。代入先の型から別の status にはならない(#144)
    // @ts-expect-error 実行時は 504
    const t503wrong: Middleware<any, { errors: 503 }> = timeout(1000);
    // @ts-expect-error {} でも 504
    const t503wrong2: Middleware<any, { errors: 503 }> = timeout(1000, {});
    const t504b: Middleware<any, { errors: 504 }> = timeout(1000, {});
    void [t503wrong, t503wrong2, t504b];
    const j = jwt<{ sub: string }>({ keys: "x".repeat(32), algorithms: ["HS256"] });
    same<MiddlewareProvides<[typeof j]>, { jwtPayload: { sub: string } }>(true);
    same<MiddlewareProvides<[ReturnType<typeof requestId>]>, { requestId: string }>(true);
    const a = createApp();
    a.get("/j", { use: [j] }, (_, c) => c.get("jwtPayload").sub);
    // rateLimit の key の c に、アプリの型を付けられる
    rateLimit<{ user: TUser }>({ windowMs: 1000, limit: 1, key: (c) => c.get("user")?.id ?? null });
}

// #141: クライアントの型に、ミドルウェアの状態コードを出す
{
    const routes141 = defineRoutes("/api", { use: [requireUser, rateLimit({ windowMs: 1, limit: 1 })] })({
        "GET /me": (_, c) => ({ name: c.get("user").name }),
        "POST /notes": endpoint({ body: z.object({ text: z.string() }) }, () => c404()),
    });
    const c404 = () => ({ ok: true });
    const api = client<typeof routes141, { error: { message: string } }>("https://example.com");
    async function check() {
        const res = await api("GET /api/me");
        if (res.status === 401 || res.status === 429) same<typeof res.error, { message: string }>(true);
        if (res.status === 404) same<typeof res.error, unknown>(true);
        if (res.ok) same<typeof res.data, { name: string }>(true);
        // スキーマのあるルートは 400 も
        const posted = await api("POST /api/notes", { body: { text: "a" } });
        if (posted.status === 400) same<typeof posted.error, { message: string }>(true);
    }
    void check;
    // 2 つ目の型引数を渡さなければ unknown
    const plainApi = client<typeof routes141>("https://example.com");
    async function checkPlain() {
        const res = await plainApi("GET /api/me");
        if (res.status === 401) same<typeof res.error, unknown>(true);
    }
    void checkPlain;
    void HttpError;
}

// bodyLimit に onError を渡したときの 413 は、アプリの onError の本文ではないので、型には 400 だけを出す
{
    const own = bodyLimit({ maxSize: 1, onError: () => "too large" });
    same<MiddlewareErrors<[typeof own]>, 400>(true);
    const thrown = bodyLimit({ maxSize: 1 });
    same<MiddlewareErrors<[typeof thrown]>, 400 | 413>(true);
}

// --- selfHeal() は errors: 503 を宣言する。chaos() は宣言しない(#148・#149) ---

import { selfHeal } from "../src/self-heal.ts";
import { chaos } from "../src/chaos.ts";
import type { ClientErrors, StatusOf } from "../src/client.ts";

{
    same<MiddlewareErrors<[ReturnType<typeof selfHeal>]>, 503>(true);
    same<MiddlewareErrors<[ReturnType<typeof chaos>]>, never>(true);

    // ルートの use で付けると、型付きクライアントで 503 の error に、onError の本文の型が付く
    type Problem = { title: string };
    const t = defineRoutes({
        "GET /search": endpoint({ use: [selfHeal({ slow: "2s" })] }, () => ({ hits: 1 })),
        "GET /chaos": endpoint({ use: [chaos({ enabled: false })] }, () => "x"),
    });
    same<StatusOf<ClientErrors<typeof t, "GET /search", Problem>>, 503>(true);
    same<Extract<ClientErrors<typeof t, "GET /search", Problem>, { status: 503 }>["error"], Problem>(true);
    // chaos() の 500・503 は開発中だけのものなので、型に入れない
    same<StatusOf<ClientErrors<typeof t, "GET /chaos", Problem>>, never>(true);

    // 時間は数か、単位付きの文字列
    selfHeal({ window: 30_000, cooldown: "10s", slow: "500ms" });
    selfHeal({ window: "1m" });
    // @ts-expect-error 単位のない文字列は書けない
    selfHeal({ slow: "2" });
}

// --- ルートの use: アプリの型と違う型で変数を読む・入れるミドルウェアは付けられない ---
// 下の @ts-expect-error の行は、どれも 0.4.x では型エラーにならず、ミドルウェアの中かハンドラーの c.get() の型が嘘になっていた

import type { JwtVariables } from "../src/jwt.ts";

// 同じ名前を string で入れるミドルウェア
const setsUserName: Middleware<{}, { vars: { user: string } }> = async (c, next) => {
    c.set("user", "a");
    return next();
};
{
    // アプリでは user は string。TUser で読む・入れるミドルウェアは食い違う
    const a = createApp<{ user: string }>();
    // @ts-expect-error 読むだけのもの: 中の c.get("user") が TUser | undefined になるが、値は string
    a.get("/reads", { use: [readsUser] }, () => "x");
    // @ts-expect-error 入れるもの: ハンドラーの c.get("user") が TUser になるが、アプリのほかの場所では string
    a.get("/sets", { use: [requireUser] }, () => "x");
    // @ts-expect-error app.on も同じ
    a.on(["PUT"], "/on", { use: [requireUser] }, () => "x");
    // 同じ型なら付けられる
    a.get("/ok", { use: [setsUserName] }, (_, c) => c.get("user").toUpperCase());

    // { Bindings, Variables } の形でも Variables と比べる
    const w = createApp<{ Bindings: { KV: string }; Variables: { user: string } }>();
    // @ts-expect-error
    w.get("/w", { use: [requireUser] }, () => "x");

    // 同じ use の中で食い違うものどうしも
    const d = createApp();
    // @ts-expect-error setsUserName は string を入れ、readsUser は TUser として読む
    d.get("/both", { use: [setsUserName, readsUser] }, () => "x");

    // jwt() の payload の型
    const j = createApp<JwtVariables<{ sub: string; role: "admin" }>>();
    // @ts-expect-error アプリでは role は "admin"
    j.get("/j", { use: [jwt<{ sub: string; role: "user" }>({ keys: "x".repeat(32), algorithms: ["HS256"] })] }, () => "x");
    j.get("/j2", { use: [jwt<{ sub: string; role: "admin" }>({ keys: "x".repeat(32), algorithms: ["HS256"] })] }, (_, c) => c.get("jwtPayload").role);
}

// createRouter・router.get・defineRoutes・endpoint も同じ
{
    // createRouter(prefix, { use }) と defineRoutes(prefix, { use }) は、use の中どうしで比べる
    // (createRouter<"/r", V>(...) のように型引数を書くと、use の型が推論されないので比べられない。use の vars も付かない)
    // @ts-expect-error
    createRouter("/r", { use: [setsUserName, readsUser] });
    const r = createRouter<"/r2", { user: string }>("/r2");
    // @ts-expect-error
    r.get("/x", { use: [readsUser] }, () => "x");
    r.get("/y", { use: [setsUserName] }, (_, c) => c.get("user").toUpperCase());
    // ルーターの use が入れる変数とも比べる
    const r3 = createRouter("/r3", { use: [requireUser] });
    // @ts-expect-error requireUser は TUser を入れる
    r3.get("/x", { use: [setsUserName] }, () => "x");

    // @ts-expect-error
    defineRoutes("/t", { use: [setsUserName, readsUser] });
    defineRoutes("/t2", { use: [setsUserName] });

    // @ts-expect-error endpoint は、use の中どうしで比べる
    endpoint({ use: [setsUserName, readsUser] }, () => "x");
}

// これまでどおり付けられるもの
{
    // 既定のアプリの型(変数の名前を決めていない)なら、比べない
    const a = createApp();
    a.get("/a", { use: [requireUser, readsUser, logger(), requestId()] }, (_, c) => c.get("user").name + c.get("requestId"));
    // アプリの型と同じ
    const b = createApp<{ user: TUser }>();
    b.get("/b", { use: [requireUser, readsUser] }, (_, c) => c.get("user").name);
    // アプリの型にない名前
    const o = createApp<{ other: number }>();
    o.get("/o", { use: [requireUser] }, (_, c) => c.get("user").name);
    // rateLimit<V>() の key の c
    b.get("/rl", { use: [rateLimit<{ user: TUser }>({ windowMs: 1, limit: 1, key: (c) => c.get("user")?.id ?? "" })] }, () => "x");
    endpoint({ use: [requireUser, readsUser] }, (_, c) => c.get("user").name);
}

// --- app.use() からアプリの型を育てる(#160) ---

import type { App } from "../src/index.ts";
{
    const reqId: Middleware<{}, { vars: { rid: string } }> = async (c, next) => {
        c.set("rid", "x");
        return next();
    };
    // つなげた分だけ、undefined なしになる
    const a = createApp().use(requireUser).use(reqId).use(readsUser);
    a.get("/me", (_, c) => {
        { const got = c.get("user"); same<typeof got, TUser>(true); }
        { const got = c.get("rid"); same<typeof got, string>(true); }
        return c.get("user").name;
    });
    a.get("/x/:id", { params: { id: "int" } }, ({ id }, c) => `${id} ${c.get("user").name}`);
    a.on(["PUT"], "/on", (_, c) => c.get("user").name);
    a.routes({ "GET /t": (_, c) => c.get("user").name });
    // その場で書いたミドルウェアの c にも付く(登録した順に動くので)
    a.use(async (c, next) => {
        { const got = c.get("user"); same<typeof got, TUser>(true); }
        return next();
    });
    // onError と notFound には付かない(requireUser が投げたあとにも呼ばれる)
    a.onError((_, c) => {
        { const got = c.get("user"); same<typeof got, unknown>(true); }
        return "x";
    });
    // (c: Context) を受ける関数に渡せる。App<V> の変数にも入る
    const helper = (c: Context) => c.req.url;
    a.get("/h", (_, c) => helper(c));
    const plainTyped: App = a;
    void plainTyped;

    // パスを付けた use は型を育てない
    const s = createApp().use("/admin", requireUser);
    // @ts-expect-error アプリの型にも、ルートの use にもない
    s.get("/admin/x", (_, c) => c.get("user"));

    // つなぐ前の変数のまま登録したルートには付かない(実行時は動くが、型は undefined のまま)
    const base = createApp<{ user: TUser }>();
    base.use(requireUser);
    base.get("/b", (_, c) => {
        { const got = c.get("user"); same<typeof got, TUser | undefined>(true); }
        return "b";
    });

    // { Bindings, Variables } の形でも、Variables に足す
    const w = createApp<{ Bindings: { KV: string }; Variables: { other: number } }>().use(requireUser);
    w.get("/w", (_, c) => `${c.env.KV} ${c.get("user").name}`);

    // 0.4.x ではアプリの型が同じ変数を持つときしか付けられなかった。いまはルートの use と同じく付けられる
    createApp().use(requireUser).use(requestId()).use(logger());
    createApp<{ other: number }>().use(requireUser);
}

// app.use() でも、アプリの型と違う型で変数を読む・入れるミドルウェアは付けられない
{
    const a = createApp<{ user: string }>();
    // @ts-expect-error
    a.use(readsUser);
    // @ts-expect-error
    a.use(requireUser);
    // @ts-expect-error パスを付けても
    a.use("/admin", requireUser);
    a.use(setsUserName);
    // 前の use が入れた変数とも比べる
    // @ts-expect-error requireUser は TUser を入れた
    createApp().use(requireUser).use(setsUserName);
    // ルートの use も、アプリの use が入れた変数と比べる
    // @ts-expect-error
    createApp().use(requireUser).get("/r", { use: [setsUserName] }, () => "x");
    // jwt<T>() の T は、アプリの JwtVariables<T> と同じにする
    const j = createApp<JwtVariables<{ sub: string; role: "admin" }>>();
    // @ts-expect-error jwt() だけでは JwtPayload(sub がないこともある)
    j.use("/api", jwt({ keys: "x".repeat(32), algorithms: ["HS256"] }));
    j.use("/api", jwt<{ sub: string; role: "admin" }>({ keys: "x".repeat(32), algorithms: ["HS256"] }));
    // 既定の JwtVariables なら、jwt() のままでよい
    createApp<JwtVariables>().use("/api", jwt({ keys: "x".repeat(32), algorithms: ["HS256"] }));
}
