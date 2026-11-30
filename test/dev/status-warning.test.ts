import { describe, expect, spyOn, test } from "bun:test";
import { createApp, createRouter } from "../../src/index.ts";
import { devtools } from "../../src/dev/index.ts";
import { SERVER_MESSAGES } from "../../src/dev/server-messages.ts";

// c.status() のあとに status を省いた c.json() / c.text() を呼ぶと、型は 200 なのに応答はその status になる(#179)
// 開発モードでは、ルートのハンドラーがそうしたときに、直し方を警告する

const get = (app: { fetch(req: Request): Response | Promise<Response> }, path: string) =>
    Promise.resolve(app.fetch(new Request(`http://localhost${path}`)));

async function warnings(run: () => Promise<void>): Promise<string[]> {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
        await run();
        return warn.mock.calls.map((c) => String(c[0]));
    } finally {
        warn.mockRestore();
    }
}

const dev = (lang: "en" | "ja" = "en") => createApp({ dev: devtools({ lang }) });

describe("c.status() のあとの c.json() / c.text()", () => {
    test("200 以外にしたあと、status を省いた c.json() を返すと警告する(応答は変えない)", async () => {
        const app = dev();
        app.get("/items/:id", ({ id }, c) => {
            if (id === "0") {
                c.status(404);
                return c.json({ message: "not found" });
            }
            return c.json({ id });
        });
        let res: Response | undefined;
        const out = await warnings(async () => {
            res = await get(app, "/items/0");
        });

        expect(res!.status).toBe(404);
        expect(await res!.json()).toEqual({ message: "not found" });
        expect(out).toEqual([
            "[senri] GET /items/:id: c.json() was called without a status after c.status(404). The response is 404, but its type says 200, so a typed client reads the body as a success. Write c.json(body, 404). Senri 1.0.0 is planned to make this an error.",
        ]);
    });

    test("c.text() も同じ", async () => {
        const app = dev();
        app.get("/a", (_, c) => {
            c.status(418);
            return c.text("teapot");
        });
        const out = await warnings(async () => {
            expect((await get(app, "/a")).status).toBe(418);
        });

        expect(out).toHaveLength(1);
        expect(out[0]).toContain("GET /a: c.text() was called without a status after c.status(418)");
        expect(out[0]).toContain("Write c.text(body, 418).");
    });

    test("201 でも警告する(型は 200 なので)", async () => {
        const app = dev();
        app.post("/a", (_, c) => {
            c.status(201);
            return c.json({ ok: true });
        });
        const out = await warnings(async () => {
            await app.fetch(new Request("http://localhost/a", { method: "POST" }));
        });

        expect(out).toHaveLength(1);
        expect(out[0]).toContain("POST /a: c.json()");
    });

    test("非同期のハンドラーでも警告する", async () => {
        const app = dev();
        app.get("/a", async (_, c) => {
            await Promise.resolve();
            c.status(404);
            return c.json({});
        });
        const out = await warnings(async () => {
            await get(app, "/a");
        });

        expect(out).toHaveLength(1);
    });

    test("同じルート・同じ呼び方・同じ status の警告は、1回だけ", async () => {
        const app = dev();
        app.get("/a", (_, c) => {
            c.status(404);
            return c.json({});
        });
        const out = await warnings(async () => {
            await get(app, "/a");
            await get(app, "/a");
        });

        expect(out).toHaveLength(1);
    });

    test("ルーターのルートでも、つないだあとのパスで警告する", async () => {
        const app = dev();
        const router = createRouter("/v1");
        router.get("/a", (_, c) => {
            c.status(404);
            return c.json({});
        });
        app.route(router);
        const out = await warnings(async () => {
            await get(app, "/v1/a");
        });

        expect(out[0]).toContain("GET /v1/a: c.json()");
    });

    describe("警告しないもの", () => {
        test("status を書いたとき", async () => {
            const app = dev();
            app.get("/a", (_, c) => {
                c.status(404);
                return c.json({}, 404);
            });
            app.get("/b", (_, c) => {
                c.status(404);
                return c.text("x", 404);
            });
            const out = await warnings(async () => {
                await get(app, "/a");
                await get(app, "/b");
            });

            expect(out).toEqual([]);
        });

        test("c.status() を呼んでいない、または 200 のとき", async () => {
            const app = dev();
            app.get("/a", (_, c) => c.json({}));
            app.get("/b", (_, c) => {
                c.status(200);
                return c.text("x");
            });
            app.get("/c", (_, c) => {
                c.status(404);
                c.status(200);
                return c.json({});
            });
            const out = await warnings(async () => {
                await get(app, "/a");
                await get(app, "/b");
                await get(app, "/c");
            });

            expect(out).toEqual([]);
        });

        test("値を返したとき(c.status() の status でよい)", async () => {
            const app = dev();
            app.post("/a", (_, c) => {
                c.status(201);
                return { id: 1 };
            });
            app.get("/b", (_, c) => {
                c.status(404);
                return "not found";
            });
            let status = 0;
            const out = await warnings(async () => {
                status = (await app.fetch(new Request("http://localhost/a", { method: "POST" }))).status;
                await get(app, "/b");
            });

            expect(status).toBe(201);
            expect(out).toEqual([]);
        });

        test("c.html() と c.redirect()", async () => {
            const app = dev();
            app.get("/a", (_, c) => {
                c.status(404);
                return c.html("<p>x</p>");
            });
            app.get("/b", (_, c) => {
                c.status(404);
                return c.redirect("/a");
            });
            const out = await warnings(async () => {
                await get(app, "/a");
                await get(app, "/b");
            });

            expect(out).toEqual([]);
        });

        test("onError・notFound・ミドルウェア(型がクライアントに届かない)", async () => {
            const app = dev();
            app.onError((_, c) => c.json({ error: true }));
            app.notFound((c) => c.json({ error: "not found" }));
            app.use("/guard", (c, next) => {
                if (c.req.headers.get("authorization") === null) {
                    c.status(401);
                    return c.json({ error: "login" });
                }
                return next();
            });
            app.get("/guard", () => "ok");
            app.get("/boom", () => {
                throw new Error("boom");
            });
            const out = await warnings(async () => {
                await get(app, "/missing");
                await get(app, "/guard");
                expect((await get(app, "/boom")).status).toBe(500);
            });

            expect(out).toEqual([]);
        });
    });

    test("ミドルウェアが 200 以外にしたあと、ハンドラーが status を省くと警告する", async () => {
        const app = dev();
        app.use("/a", (c, next) => {
            c.status(202);
            return next();
        });
        app.get("/a", (_, c) => c.json({}));
        const out = await warnings(async () => {
            expect((await get(app, "/a")).status).toBe(202);
        });

        expect(out).toHaveLength(1);
        expect(out[0]).toContain("c.status(202)");
    });

    test("リクエストごとに数える(前のリクエストの警告を引きずらない)", async () => {
        const app = dev();
        app.get("/a", ({}, c) => {
            if (c.req.headers.has("x-fail")) {
                c.status(404);
                return c.json({});
            }
            return c.json({});
        });
        const out = await warnings(async () => {
            await app.fetch(new Request("http://localhost/a", { headers: { "x-fail": "1" } }));
            await get(app, "/a");
        });

        expect(out).toHaveLength(1);
    });

    test("日本語の警告も出る", async () => {
        const app = dev("ja");
        app.get("/a", (_, c) => {
            c.status(404);
            return c.json({});
        });
        const out = await warnings(async () => {
            await get(app, "/a");
        });

        expect(out).toEqual([
            "[senri] GET /a: c.status(404) のあとに、status を省いて c.json() を呼びました。応答は 404 ですが、型は 200 なので、型付きクライアントは本文を成功のデータとして読みます。c.json(body, 404) と書いてください。Senri 1.0.0 では、この書き方はエラーになる予定です",
        ]);
    });

    test("開発モードでないアプリは、何も出さず、応答も同じ", async () => {
        const app = createApp();
        app.get("/a", (_, c) => {
            c.status(404);
            return c.json({ message: "x" });
        });
        let res: Response | undefined;
        const out = await warnings(async () => {
            res = await get(app, "/a");
        });

        expect(out).toEqual([]);
        expect(res!.status).toBe(404);
    });

    test("文言の en と ja は同じキーを持つ", () => {
        expect(Object.keys(SERVER_MESSAGES.ja).sort()).toEqual(Object.keys(SERVER_MESSAGES.en).sort());
    });
});
