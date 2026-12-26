// Code interpreter file proxy: ids can't walk the URL onto other OpenAI
// endpoints, and users only get files from containers in their own chats.
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import type { AddressInfo } from "node:net";
import { containerFileUrl, createContainerFileHandler, isContainerFileId, isContainerId } from "../../src/core/code_interpreter/container_files";

const C = "cntr_682e30e7a2c48191b2e0cb3a5b1e3e0b";
const F = "cfile_682e30f8c1d88191a7f3c9d0e1b2a3c4";

describe("container file ids", () => {
    it("accepts OpenAI's own id shapes", () => {
        assert.ok(isContainerId(C));
        assert.ok(isContainerFileId(F));
    });
    it("refuses path tricks and other id kinds", () => {
        for (const bad of ["../../../files", "..%2Ffiles", "cntr_x/../../files", "cntr_x?a=1", "cntr_", "file-abc", "cntr_ab cd", ""]) {
            assert.equal(isContainerId(bad), false, bad);
            assert.equal(isContainerFileId(bad.replace("cntr_", "cfile_")), false, bad);
        }
    });
    it("builds only container URLs", () => {
        assert.equal(containerFileUrl(C, F, true), `https://api.openai.com/v1/containers/${C}/files/${F}/content`);
        // Even if an unchecked id slipped through, encoding keeps it one segment.
        assert.equal(new URL(containerFileUrl("x", "../../../files?", true)).pathname, "/v1/containers/x/files/..%2F..%2F..%2Ffiles%3F/content");
    });
});

describe("GET /code_interpreter/files/:containerId/:fileId", () => {
    const fetched: string[] = [];
    let base = "";
    let server: ReturnType<express.Express["listen"]>;

    before(async () => {
        const fakeFetch = (async (url: string) => {
            fetched.push(String(url));
            if (String(url).endsWith("/content")) return new Response("hello", { status: 200, headers: { "content-type": "text/plain" } });
            return new Response(JSON.stringify({ path: "/mnt/data/report.txt" }), { status: 200 });
        }) as unknown as typeof fetch;
        const app = express();
        app.use((req, _res, next) => { (req as any).user = { sub: String(req.headers["x-user"] ?? "") }; next(); });
        app.get("/code_interpreter/files/:containerId/:fileId", createContainerFileHandler({
            apiKey: "sk-test",
            // u1's chats mention C; nobody else's do.
            ownsContainer: async (userId, containerId) => userId === "u1" && containerId === C,
            fetch: fakeFetch,
        }));
        await new Promise<void>((resolve) => { server = app.listen(0, resolve); });
        base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/code_interpreter/files`;
    });
    after(() => server.close());

    const get = (path: string, user = "u1") => fetch(`${base}/${path}`, { headers: { "x-user": user } });

    it("serves the owner's file", async () => {
        fetched.length = 0;
        const res = await get(`${C}/${F}`);
        assert.equal(res.status, 200);
        assert.equal(await res.text(), "hello");
        assert.match(res.headers.get("content-disposition") ?? "", /report\.txt/);
        assert.deepEqual(fetched, [containerFileUrl(C, F), containerFileUrl(C, F, true)]);
    });

    it("refuses another user's container without calling OpenAI", async () => {
        fetched.length = 0;
        const res = await get(`${C}/${F}`, "u2");
        assert.equal(res.status, 404);
        assert.equal(fetched.length, 0);
    });

    it("refuses encoded path traversal without calling OpenAI", async () => {
        fetched.length = 0;
        for (const path of [`x/..%2F..%2F..%2Ffiles%2Ffile-abc`, `x/..%2F..%2F..%2Ffiles%3F`, `${C}/..%2F..%2F..%2Ffiles`, `..%2F..%2Ffiles/${F}`]) {
            const res = await get(path);
            assert.equal(res.status, 400, path);
        }
        assert.equal(fetched.length, 0);
    });
});
