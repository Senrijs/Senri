// 開発モードの Context。c.status() で 200 以外にしたあとに、status を省いた c.json() / c.text() を呼んだことを覚える
// (型は 200 なのに、実行時の応答はその status になる。型付きクライアントの型と食い違う。#179)
// 本体の Context は何も変えない。開発モードの fetch(src/dev/index.ts)だけがこちらを作るので、本番の本体は増えない
import { Context, type ExecutionContext, type HandlerResult, type TypedResponse } from "../context.ts";

export class DevContext extends Context<any, any> {
    // c.status() で最後に決めた status(Context の #status は読めないので、ここでも持つ)
    #status = 200;
    // 返した値(オブジェクトや文字列)から作る応答は、c.status() の status でよいので数えない(toResponse の中だけ)
    #converting = false;
    // 食い違う呼び出しの数と、最後のもの。ルートのハンドラーが動いている間に増えたかを、dev の fetch が見る
    untypedCount = 0;
    untyped: { call: "c.json" | "c.text"; status: number } | undefined;

    constructor(req: Request, info?: unknown, ctx?: ExecutionContext) {
        super(req, info, ctx);
    }

    override status(code: number): this {
        this.#status = code;
        return super.status(code);
    }

    override toResponse(value: HandlerResult): Response {
        this.#converting = true;
        try {
            return super.toResponse(value);
        } finally {
            this.#converting = false;
        }
    }

    #check(call: "c.json" | "c.text", status: number | undefined): void {
        if (status === undefined && this.#status !== 200 && !this.#converting) {
            this.untypedCount++;
            this.untyped = { call, status: this.#status };
        }
    }

    override json<T>(data: T): TypedResponse<T, 200, "json">;
    override json<T, S extends number = 200>(data: T, status?: S): TypedResponse<T, S, "json">;
    override json(data: unknown, status?: number): TypedResponse<unknown, number, "json"> {
        this.#check("c.json", status);
        return super.json(data, status);
    }

    override text(body: string): TypedResponse<string, 200, "text">;
    override text<S extends number = 200>(body: string, status?: S): TypedResponse<string, S, "text">;
    override text(body: string, status?: number): TypedResponse<string, number, "text"> {
        this.#check("c.text", status);
        return super.text(body, status);
    }
}
