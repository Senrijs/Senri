import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createApp } from "../src/index.ts";
import { chaos, createChaos, type CreateChaosOptions } from "../src/chaos.ts";
import { explainText } from "../src/dev/explain.ts";
import { errorCode } from "../src/errors.ts";
import { bundleOf } from "./bundle.ts";

const g = globalThis as { Deno?: unknown };

// ログはターミナルの言語で出るので、テストでは日本語に決める
const env = { NODE_ENV: process.env.NODE_ENV, LC_ALL: process.env.LC_ALL };
beforeEach(() => {
    process.env.LC_ALL = "ja_JP.UTF-8";
});
afterEach(() => {
    for (const [name, value] of Object.entries(env)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
    }
    delete g.Deno;
});

type Sent = { url: string; method: string; headers: Record<string, string> };

// 外には出さない偽の fetch。届いたものを sent に残して、body を返す
function fakeBase(body: string | null | (() => Response) = "hello world", headers: Record<string, string> = {}) {
    const sent: Sent[] = [];
    const base = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const req = new Request(input, init);
        sent.push({ url: req.url, method: req.method, headers: Object.fromEntries(req.headers) });
        if (typeof body === "function") return body();
        return new Response(body, { headers });
    }) as typeof fetch;
    return { base, sent };
}

function make(options: Omit<CreateChaosOptions, "log" | "baseFetch">, base = fakeBase()) {
    const lines: string[] = [];
    const made = createChaos({ ...options, baseFetch: base.base, log: (line) => lines.push(line) });
    return { ...made, lines, sent: base.sent };
}

// fetch の行だけ(起動時の警告を除く)
const callLines = (lines: string[]) => lines.filter((line) => line.startsWith("[senri] chaos: "));

async function rejection(promise: Promise<unknown>): Promise<unknown> {
    try {
        await promise;
    } catch (err) {
        return err;
    }
    throw new Error("did not reject");
}

// 本文を最後まで読む。途中で切れたら、そこまでのバイト数とエラーを返す
async function readAll(res: Response): Promise<{ bytes: number; text: string; error: unknown }> {
    const reader = res.body!.getReader();
    const chunks: Uint8Array[] = [];
    let error: unknown;
    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            chunks.push(value);
        }
    } catch (err) {
        error = err;
    }
    const all = Buffer.concat(chunks);
    return { bytes: all.byteLength, text: all.toString("utf8"), error };
}

// かたまりに分けて流す本文
const chunked = (parts: string[], headers: Record<string, string> = {}) => () =>
    new Response(
        new ReadableStream({
            start(controller) {
                for (const part of parts) controller.enqueue(new TextEncoder().encode(part));
                controller.close();
            },
        }),
        { headers },
    );

describe("createChaos(): 本番の守り", () => {
    test("enabled: true がなければ、壊さない(警告も出さない)", async () => {
        for (const enabled of [false, "true" as unknown as boolean, undefined as unknown as boolean]) {
            const { fetch, lines, sent } = make({ enabled, fetch: { fails: { rate: 1 } } });
            expect((await fetch("https://api.example.com/")).status).toBe(200);
            expect(sent.length).toBe(1);
            expect(lines).toEqual([]);
        }
    });

    test("オフでも X-Senri-Chaos は外してから送る(どの書き方でも)。読めない値でもエラーにしない", async () => {
        const { fetch, sent } = make({ enabled: false });
        await fetch("https://a.example/", { headers: { "X-Senri-Chaos": "status=503", "x-keep": "1" } });
        await fetch("https://a.example/", { headers: new Headers({ "x-senri-chaos": "nope", "x-keep": "1" }) });
        await fetch("https://a.example/", { headers: [["X-SENRI-CHAOS", "fail"], ["x-keep", "1"]] });
        await fetch(new Request("https://a.example/", { headers: { "x-senri-chaos": "fail", "x-keep": "1" } }));
        expect(sent.map((s) => s.headers)).toEqual(Array(4).fill({ "x-keep": "1" }));
    });

    test("init.headers があれば、それが送られる(Request のヘッダーは使われない)。そちらから外す", async () => {
        const { fetch, sent } = make({ enabled: false });
        // (Bun は空のヘッダーを渡すと Request のヘッダーを残すので、ほかのヘッダーも入れておく)
        await fetch(new Request("https://a.example/", { headers: { "x-from-request": "1" } }), { headers: { "x-senri-chaos": "fail", "x-from-init": "1" } });
        expect(sent[0]!.headers).toEqual({ "x-from-init": "1" });
    });

    test("オフでも、オプションの書き間違いは起動時に知らせる", () => {
        expect(() => createChaos({ enabled: false, fetch: { fails: { rate: 2 } } })).toThrow("fetch.fails.rate");
    });

    test("NODE_ENV=production で enabled: true なら、起動時にエラーで止める", () => {
        process.env.NODE_ENV = "production";
        let err: unknown;
        try {
            createChaos({ enabled: true, fetch: { fails: { rate: 1 } } });
        } catch (e) {
            err = e;
        }
        expect(errorCode(err)).toBe("chaos_production");
    });

    test("NODE_ENV=production でも、enabled: false なら止めない", async () => {
        process.env.NODE_ENV = "production";
        const { fetch } = make({ enabled: false, fetch: { fails: { rate: 1 } } });
        expect((await fetch("https://a.example/")).status).toBe(200);
    });

    test("Deno で NODE_ENV を読む許可がなければ、エラーで止める", () => {
        g.Deno = {
            permissions: { querySync: () => ({ state: "prompt" }) },
            env: {
                get: () => {
                    throw new Error("asked for permission");
                },
            },
        };
        let err: unknown;
        try {
            createChaos({ enabled: true });
        } catch (e) {
            err = e;
        }
        expect(errorCode(err)).toBe("chaos_env_unreadable");
    });

    test("globalThis.fetch は差し替えない。baseFetch がなければ、呼ばれたときの globalThis.fetch を使う", async () => {
        const original = globalThis.fetch;
        createChaos({ enabled: true, log: () => {}, fetch: { fails: { rate: 1 } } });
        expect(globalThis.fetch).toBe(original);

        const { fetch } = createChaos({ enabled: false });
        const seen: string[] = [];
        globalThis.fetch = (async (input: RequestInfo | URL) => {
            seen.push(String(input));
            return new Response("from global");
        }) as typeof fetch;
        try {
            expect(await (await fetch("https://later.example/")).text()).toBe("from global");
        } finally {
            globalThis.fetch = original;
        }
        expect(seen).toEqual(["https://later.example/"]);
    });

    test("起動時の警告は、リクエストと fetch をまとめて 1 回だけ出す", () => {
        const { lines } = make({
            enabled: true,
            seed: 7,
            errors: { rate: 0.5, status: 503 },
            fetch: [
                { match: "api.example.com", latency: { rate: 0.2, ms: [500, 3000] }, cuts: { rate: 0.1 } },
                { match: /\.internal$/, fails: { rate: 0.05 }, errors: { rate: 0.1, status: [502, 503] } },
                { match: () => true },
            ],
        });
        expect(lines).toEqual([
            "[senri] chaos() が有効です: リクエストをわざと遅らせたり、失敗させたりします。デプロイする前に外すか、enabled: false にしてください",
            "[senri]   エラー: リクエストの 50% に状態コード 503",
            '[senri]   "api.example.com" への fetch:',
            "[senri]     遅延: 呼び出しの 20% に 500-3000 ms",
            "[senri]     本文を切る: 呼び出しの 10% で、Content-Length の半分(なければ最初のかたまり)のあと",
            "[senri]   /\\.internal$/ への fetch:",
            "[senri]     エラー: 呼び出しの 10% に状態コード 502, 503(送らない)",
            "[senri]     接続の失敗: 呼び出しの 5%(送らない)",
            "[senri]   match の関数が選んだホストへの fetch:",
            "[senri]     壊さない",
            "[senri]   シード: 7(seed: 7 を渡すと、同じ順番で壊れます)",
            "[senri]   X-Senri-Chaos ヘッダー: latency=<ミリ秒>、status=<400〜599>、throw、none(カンマ区切り)",
            "[senri]   fetch の X-Senri-Chaos ヘッダー: latency=<ミリ秒>、status=<400〜599>、fail、cut[=<バイト数>]、none(送る前に外します)",
        ]);
    });
});

describe("createChaos(): fetch の壊し方", () => {
    test("errors: 送らずに、その状態コードを返す(X-Senri-Chaos: injected 付き)", async () => {
        const { fetch, lines, sent } = make({ enabled: true, seed: 1, fetch: { errors: { rate: 1, status: 503 } } });
        const res = await fetch("https://api.example.com/users?token=secret", { method: "post" });
        expect(res.status).toBe(503);
        expect(res.headers.get("x-senri-chaos")).toBe("injected");
        expect(await res.text()).toBe("503 Injected by chaos() on purpose");
        expect(sent).toEqual([]);
        // クエリ(秘密が入りうる)はログに出さない
        expect(callLines(lines)).toEqual(["[senri] chaos: fetch POST api.example.com/users を送らずに、503 を返した"]);
    });

    test("errors: HEAD には本文を付けない", async () => {
        const { fetch } = make({ enabled: true, fetch: { errors: { rate: 1, status: 500 } } });
        const res = await fetch("https://a.example/", { method: "HEAD" });
        expect(res.status).toBe(500);
        expect(res.body).toBeNull();
    });

    test("fails: 送らずに、TypeError で reject する(dev の説明つき)", async () => {
        const { fetch, lines, sent } = make({ enabled: true, fetch: { fails: { rate: 1 } } });
        const err = await rejection(fetch("https://db.internal/query"));
        expect(err).toBeInstanceOf(TypeError);
        expect(errorCode(err)).toBe("chaos_fetch_fail");
        expect(explainText(err, "ja")).toContain("わざと失敗させました");
        expect(sent).toEqual([]);
        expect(callLines(lines)).toEqual(["[senri] chaos: fetch GET db.internal/query の接続を失敗させた"]);
    });

    test("latency: 待ってから送る", async () => {
        const { fetch, lines, sent } = make({ enabled: true, fetch: { latency: { rate: 1, ms: 60 } } });
        const start = performance.now();
        const res = await fetch("https://a.example/x");
        expect(performance.now() - start).toBeGreaterThanOrEqual(50);
        expect(await res.text()).toBe("hello world");
        expect(sent.length).toBe(1);
        expect(callLines(lines)).toEqual(["[senri] chaos: fetch GET a.example/x に 60ms の遅延を入れた"]);
    });

    test("latency: 待っているあいだに中止されたら、中止の理由で reject して、送らない", async () => {
        const { fetch, sent } = make({ enabled: true, fetch: { latency: { rate: 1, ms: 5000 } } });
        const controller = new AbortController();
        const pending = rejection(fetch("https://a.example/", { signal: controller.signal }));
        controller.abort(new Error("gave up"));
        expect(((await pending) as Error).message).toBe("gave up");
        expect(sent).toEqual([]);
    });

    test("latency と errors を一緒に: 待ってから返す", async () => {
        const { fetch, lines } = make({ enabled: true, fetch: { latency: { rate: 1, ms: 1 }, errors: { rate: 1, status: 502 } } });
        expect((await fetch("https://a.example/")).status).toBe(502);
        expect(callLines(lines)).toEqual(["[senri] chaos: fetch GET a.example/ に 1ms の遅延を入れてから、送らずに 502 を返した"]);
    });

    test("cuts: Content-Length があれば、半分まで流してから TypeError で切る", async () => {
        const { fetch, lines, sent } = make({ enabled: true, fetch: { cuts: { rate: 1 } } }, fakeBase("0123456789", { "content-length": "10" }));
        const res = await fetch("https://a.example/file");
        expect(sent.length).toBe(1);
        expect(res.status).toBe(200);
        // 本物の切れた応答と同じく、Content-Length はそのまま
        expect(res.headers.get("content-length")).toBe("10");
        const read = await readAll(res);
        expect(read.text).toBe("01234");
        expect(read.error).toBeInstanceOf(TypeError);
        expect(errorCode(read.error)).toBe("chaos_fetch_cut");
        expect(callLines(lines)).toEqual(["[senri] chaos: fetch GET a.example/file の本文を、5 バイトのあとで切った"]);
    });

    test("cuts.after: かたまりの途中でも、そのバイト数で切る", async () => {
        const { fetch } = make({ enabled: true, fetch: { cuts: { rate: 1, after: 7 } } }, fakeBase(chunked(["abcd", "efgh", "ijkl"])));
        const read = await readAll(await fetch("https://a.example/"));
        expect(read.text).toBe("abcdefg");
        expect(errorCode(read.error)).toBe("chaos_fetch_cut");
    });

    test("cuts: Content-Length がなければ、最初のかたまりのあとで切る", async () => {
        const { fetch, lines } = make({ enabled: true, fetch: { cuts: { rate: 1 } } }, fakeBase(chunked(["first", "second"])));
        const read = await readAll(await fetch("https://a.example/"));
        expect(read.text).toBe("first");
        expect(errorCode(read.error)).toBe("chaos_fetch_cut");
        expect(callLines(lines)).toEqual(["[senri] chaos: fetch GET a.example/ の本文を、最初のかたまりのあとで切った"]);
    });

    test("cuts: 本文が先に終わったら切らずに閉じて、そのことをログに出す", async () => {
        const { fetch, lines } = make({ enabled: true, fetch: { cuts: { rate: 1, after: 100 } } }, fakeBase(chunked(["short"])));
        const read = await readAll(await fetch("https://a.example/"));
        expect(read).toEqual({ bytes: 5, text: "short", error: undefined });
        expect(callLines(lines)[1]).toBe("[senri] chaos: fetch GET a.example/ の本文は、切る前の 5 バイトで終わったので、切らなかった");
    });

    test("cuts: 本文がちょうど after で終わるなら、切らない", async () => {
        const { fetch } = make({ enabled: true, fetch: { cuts: { rate: 1, after: 5 } } }, fakeBase(chunked(["ab", "cde"])));
        expect((await readAll(await fetch("https://a.example/"))).error).toBeUndefined();
    });

    test("cuts: 本文のない応答は切れない(そのことをログに出す)", async () => {
        const { fetch, lines } = make({ enabled: true, fetch: { cuts: { rate: 1 } } }, fakeBase(null));
        const res = await fetch("https://a.example/");
        expect(res.body).toBeNull();
        expect(callLines(lines)[1]).toContain("切る前の 0 バイトで終わった");
    });

    test("cuts: 読む側がやめたら、元の本文もやめる", async () => {
        let canceled = false;
        const base = fakeBase(
            () =>
                new Response(
                    new ReadableStream({
                        pull(controller) {
                            controller.enqueue(new TextEncoder().encode("x"));
                        },
                        cancel() {
                            canceled = true;
                        },
                    }),
                ),
        );
        const { fetch } = make({ enabled: true, fetch: { cuts: { rate: 1, after: 1000 } } }, base);
        const res = await fetch("https://a.example/");
        await res.body!.cancel();
        expect(canceled).toBe(true);
    });
});

describe("createChaos(): 相手ごとの規則", () => {
    const rules: CreateChaosOptions["fetch"] = [
        { match: "api.example.com", errors: { rate: 1, status: 501 } },
        { match: "localhost:8080", errors: { rate: 1, status: 502 } },
        { match: /\.internal$/, errors: { rate: 1, status: 503 } },
        { match: (url) => url.pathname.startsWith("/slow"), errors: { rate: 1, status: 504 } },
        { match: "API.EXAMPLE.COM", errors: { rate: 1, status: 599 } },
    ];

    test("上から最初に合った規則を使う。どれにも合わなければ壊さない", async () => {
        const { fetch } = make({ enabled: true, fetch: rules });
        const status = async (url: string) => (await fetch(url)).status;
        expect(await status("https://api.example.com/")).toBe(501);
        expect(await status("http://localhost:8080/")).toBe(502);
        expect(await status("http://localhost:9090/")).toBe(200);
        expect(await status("https://db.internal/")).toBe(503);
        expect(await status("https://other.example/slow")).toBe(504);
        expect(await status("https://other.example/")).toBe(200);
    });

    test("壊すものを書かない規則は、合ったものを壊さない(後ろの規則の前に置いて外せる)", async () => {
        const { fetch } = make({ enabled: true, fetch: [{ match: "health.example.com" }, { match: () => true, fails: { rate: 1 } }] });
        expect((await fetch("https://health.example.com/")).status).toBe(200);
        expect(await rejection(fetch("https://other.example/"))).toBeInstanceOf(TypeError);
    });

    test("Request を渡しても、その URL で選ぶ", async () => {
        const { fetch } = make({ enabled: true, fetch: rules });
        expect((await fetch(new Request("https://db.internal/x"))).status).toBe(503);
        expect((await fetch(new URL("https://api.example.com/x"))).status).toBe(501);
    });
});

describe("createChaos(): fetch の X-Senri-Chaos", () => {
    test("割合を無視して、そのとおりに壊す。ヘッダーは外して送る", async () => {
        const { fetch, lines, sent } = make({ enabled: true });
        const h = (value: string) => ({ headers: { "X-Senri-Chaos": value } });
        expect((await fetch("https://a.example/", h("status=418"))).status).toBe(418);
        expect(await rejection(fetch("https://a.example/", h("fail")))).toBeInstanceOf(TypeError);
        expect((await readAll(await fetch("https://a.example/", h("cut=3")))).text).toBe("hel");
        expect((await fetch("https://a.example/", h("latency=1, status=503"))).status).toBe(503);
        expect((await fetch("https://a.example/", h("none"))).status).toBe(200);
        expect(sent.map((s) => s.headers)).toEqual([{}, {}]);
        expect(callLines(lines)[0]).toBe("[senri] chaos: fetch GET a.example/ を送らずに、418 を返した(X-Senri-Chaos ヘッダー)");
    });

    test("none なら、割合で壊すはずのものも壊さない", async () => {
        const { fetch } = make({ enabled: true, fetch: { fails: { rate: 1 } } });
        expect((await fetch("https://a.example/", { headers: { "x-senri-chaos": "none" } })).status).toBe(200);
    });

    test.each([
        ["nope", 'unknown "nope"'],
        ["fail=1", '"fail" takes no value'],
        ["status=200", "status must be from 400 to 599"],
        ["latency=-1", "latency must be milliseconds"],
        ["cut=x", "cut takes a number of bytes"],
        ["fail, status=503", 'only one of "fail", "status" and "cut"'],
        ["cut, fail", 'only one of "fail", "status" and "cut"'],
        ["none, fail", '"none" cannot be combined'],
        ["fail, fail", '"fail" is given twice'],
    ])("読めない値 %p は、送らずに TypeError で reject する", async (value, message) => {
        const { fetch, sent } = make({ enabled: true });
        const err = await rejection(fetch("https://a.example/", { headers: { "x-senri-chaos": value } }));
        expect(err).toBeInstanceOf(TypeError);
        expect(errorCode(err)).toBe("chaos_fetch_header");
        expect((err as Error).message).toContain(message);
        expect(sent).toEqual([]);
    });
});

describe("createChaos(): シード", () => {
    const outcome = async (fetch: typeof globalThis.fetch, n: number) => {
        const out: string[] = [];
        for (let i = 0; i < n; i++) {
            try {
                out.push(String((await fetch("https://a.example/")).status));
            } catch {
                out.push("fail");
            }
        }
        return out;
    };
    const options = { enabled: true, seed: 42, fetch: { errors: { rate: 0.3, status: [500, 503] }, fails: { rate: 0.2 } } } as const;

    test("同じ種なら、同じ順番で同じように壊れる", async () => {
        const a = await outcome(make(options).fetch, 40);
        const b = await outcome(make(options).fetch, 40);
        expect(a).toEqual(b);
        expect(new Set(a)).toEqual(new Set(["200", "500", "503", "fail"]));
    });

    test("fetch の割合を変えても、リクエストの壊れ方は変わらない。chaos() と同じ順番で壊れる", async () => {
        const statuses = async (middleware: ReturnType<typeof chaos>) => {
            const app = createApp();
            app.use(middleware);
            app.get("/", () => "ok");
            const out: number[] = [];
            for (let i = 0; i < 30; i++) out.push((await app.fetch(new Request("http://localhost/"))).status);
            return out;
        };
        const request = { enabled: true, seed: 9, errors: { rate: 0.3, status: 503 }, log: () => {} } as const;
        const alone = await statuses(chaos(request));
        const a = createChaos({ ...request, fetch: { fails: { rate: 0.1 } } });
        const b = createChaos({ ...request, fetch: { fails: { rate: 0.9 }, latency: { rate: 0.5, ms: 0 } } });
        // fetch を間に挟んでも、リクエストの列は進まない
        await outcome(a.fetch, 5);
        expect(await statuses(a.chaos)).toEqual(alone);
        expect(await statuses(b.chaos)).toEqual(alone);
        expect(alone).toContain(503);
    });

    test("ヘッダーで決めた呼び出しや、規則に合わない呼び出しでも、同じ数だけ引く(あとの順番がずれない)", async () => {
        const plain = make(options);
        const mixed = make({ ...options, fetch: [{ match: "a.example", ...options.fetch }] });
        await plain.fetch("https://a.example/", { headers: { "x-senri-chaos": "none" } }).catch(() => {});
        await mixed.fetch("https://unmatched.example/");
        expect(await outcome(mixed.fetch, 20)).toEqual(await outcome(plain.fetch, 20));
    });
});

describe("createChaos(): オプションの確かめ", () => {
    test.each([
        [{ fetch: { latency: { rate: 1, ms: -1 } } }, "fetch.latency.ms"],
        [{ fetch: { errors: { rate: 1, status: 200 } } }, "fetch.errors.status"],
        [{ fetch: { cuts: { rate: 1, after: 1.5 } } }, "fetch.cuts.after"],
        [{ fetch: { match: "a.example" } }, "fetch.match is for rules"],
        [{ fetch: [{ match: "" }] }, "fetch[0].match"],
        [{ fetch: [null] }, "fetch[0] must be an object"],
        [{ fetch: [{ match: "a", fails: { rate: -1 } }] }, "fetch[0].fails.rate"],
        [{ baseFetch: "nope" }, "baseFetch must be a function"],
        [{ errors: { rate: 3, status: 503 } }, "errors.rate"],
    ])("%p は TypeError", (bad, message) => {
        let err: unknown;
        try {
            createChaos({ enabled: false, ...(bad as object) } as CreateChaosOptions);
        } catch (e) {
            err = e;
        }
        expect(err).toBeInstanceOf(TypeError);
        expect(errorCode(err)).toBe("chaos_options");
        expect((err as Error).message).toContain(message);
    });
});

describe("バンドル", () => {
    test("chaos() だけを使うアプリには、fetch を壊すコードが入らない", async () => {
        const onlyChaos = await bundleOf("chaos", "chaos.ts");
        const withFetch = await bundleOf("createChaos", "chaos.ts");
        expect(withFetch).toContain("chaos_fetch_cut");
        expect(onlyChaos).not.toContain("chaos_fetch_cut");
        expect(onlyChaos).not.toContain("fetchNotCut");
    });
});
