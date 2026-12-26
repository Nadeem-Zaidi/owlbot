import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { NativeAgentService, attachmentsOf, AGENT_FILE_TOOL } from "../../src/service/native_agents/native_agent_service";
import { safeName } from "../../src/service/native_agents/native_types";
import { DocumentService } from "../../src/core/documents/document_service";

const png = Buffer.from("89504e470d0a1a0a", "hex");

describe("attachments sent to provider agents", () => {
    it("reads base64 images, URL images and files", async () => {
        const fetched: string[] = [];
        const fakeFetch = (async (url: string) => {
            fetched.push(url);
            return new Response(url.endsWith(".csv") ? "a,b\n1,2" : png, { headers: { "content-type": url.endsWith(".csv") ? "text/csv" : "image/png" } });
        }) as unknown as typeof fetch;
        const out = await attachmentsOf([{
            role: "user", type: "message", content: [
                { type: "input_text", text: "hi" },
                { type: "input_base64_image", source: { type: "base64", media_type: "image/jpeg", data: png.toString("base64") } },
                { type: "input_url_image", image_url: { url: "https://s3.example.com/a.png" } },
                { type: "input_file", file_id: "u/k/data.csv", fileName: "data.csv", fileUrl: "https://s3.example.com/data.csv" },
                { type: "input_file", file_id: "u/k/r.pdf", fileName: "report.pdf", fileExtension: "pdf", fileUrl: "https://s3.example.com/r" },
            ],
        } as any], fakeFetch);
        assert.deepEqual(out.map((a) => [a.kind, a.filename, a.mime]), [
            ["image", "image", "image/jpeg"], ["image", "image", "image/png"], ["file", "data.csv", "text/csv"], ["file", "report.pdf", "application/pdf"],
        ]);
        assert.equal(fetched.length, 3);
    });

    it("refuses oversized attachments", async () => {
        const big = (async () => new Response("x", { headers: { "content-length": String(50 * 1024 * 1024) } })) as unknown as typeof fetch;
        await assert.rejects(attachmentsOf([{ role: "user", content: [{ type: "input_file", fileName: "big.zip", fileUrl: "https://s3.example.com/big" }] } as any], big), /over 20 MB/);
    });

    it("keeps sandbox paths flat and harmless", () => {
        assert.equal(safeName("../../etc/passwd"), "passwd");
        assert.equal(safeName("C:\\Users\\x\\Q3 report (final).xlsx"), "Q3 report (final).xlsx");
        assert.equal(safeName("..."), "file");
        assert.equal(safeName("a;rm -rf.txt"), "a_rm -rf.txt");
    });
});

describe("files a provider agent makes", () => {
    function setup(features: any = { attachments: true, outputFiles: true }) {
        const saved: any[] = [];
        const sent: any[] = [];
        const agent = { id: "n1", user_id: "u", provider: "openai", model: "m", name: "A", remote_agent_id: "agt_1", key_id: null, mcp_servers: [], knowledge_base: false };
        const backend = {
            provider: "openai", label: "ChatGPT", hostsSessions: true, features,
            async *runTurn(o: any) {
                sent.push(o);
                yield { type: "text", text: "Here is your sheet." };
                yield { type: "file", filename: "laptops.xlsx", mime: "application/octet-stream", data: Buffer.from("PK") };
            },
        };
        const messageService = {
            runTransaction: async () => {}, getSession: async () => ({ title: "t" }), updateTitle: async () => {}, createLLMMessage: async () => {},
            loadMessages: async () => [],
        };
        const svc = new NativeAgentService({
            repo: { listFunctions: async () => [], listCodeFunctions: async () => [], activeProvider: async () => "openai" } as any,
            backends: new Map([["openai", backend as any]]),
            messageService: messageService as any, usage: { record: async () => {}, lastMessageId: async () => 0, attachToLastReply: async () => {} } as any, vectorDb: {} as any, embed: {} as any, agents: {} as any,
            files: { saveFile: async (userId, sessionId, filename, mime, data) => { saved.push({ userId, sessionId, filename, mime, size: data.length }); return { id: "f1", kind: "excel", filename, size: data.length, created_at: new Date() } as any; } },
        });
        return { svc, agent, saved, sent };
    }

    async function run(svc: any, agent: any, content: any[]) {
        const llm = (svc as any).llmFor(agent, null, false);
        const chunks: any[] = [];
        for await (const c of llm.chatStream([{ role: "user", type: "message", content }], "u", "chat1", "", new AbortController().signal)) chunks.push(c);
        return chunks;
    }

    it("keeps the file and shows it as a download card", async () => {
        const { svc, agent, saved } = setup();
        const chunks = await run(svc, agent, [{ type: "input_text", text: "make a sheet" }]);
        assert.deepEqual(saved, [{ userId: "u", sessionId: "chat1", filename: "laptops.xlsx", mime: "application/octet-stream", size: 2 }]);
        const call = chunks.find((c) => c.type === "function_call");
        assert.equal(call.name, AGENT_FILE_TOOL);
        const out = JSON.parse(chunks.find((c) => c.type === "function_call_output").output);
        assert.equal(out.generated_file.filename, "laptops.xlsx");
    });

    it("passes images through, and tells agents that can't open them", async () => {
        const img = { type: "input_base64_image", source: { type: "base64", media_type: "image/png", data: png.toString("base64") } };
        const a = setup();
        await run(a.svc, a.agent, [{ type: "input_text", text: "what is this" }, img]);
        assert.equal(a.sent[0].attachments.length, 1);
        const b = setup({ attachments: false, outputFiles: false });
        await run(b.svc, b.agent, [{ type: "input_text", text: "what is this" }, img]);
        assert.equal(b.sent[0].attachments.length, 0);
        assert.match(b.sent[0].text, /can't open attachments/);
    });
});

describe("keeping agent files", () => {
    function docs() {
        const rows: any[] = [];
        const uploads: any[] = [];
        const svc = new DocumentService(
            { addFile: async (f: any) => { rows.push(f); return { ...f, created_at: new Date() }; } } as any,
            { upload: async (files: any[], prefix: string) => { uploads.push({ prefix, ...files[0] }); return []; } } as any,
        );
        return { svc, rows, uploads };
    }
    it("files Word/Excel as previewable, anything else as a plain download with a safe type", async () => {
        const { svc, rows } = docs();
        await svc.saveFile("u", "s", "sheet.xlsx", "application/octet-stream", Buffer.from("x"));
        await svc.saveFile("u", "s", "chart.png", "image/png", Buffer.from("x"));
        await svc.saveFile("u", "s", "page.html", "text/html", Buffer.from("<script>"));
        assert.deepEqual(rows.map((r) => [r.kind, r.mime]), [
            ["excel", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"], ["file", "image/png"], ["file", "application/octet-stream"],
        ]);
        assert.ok(rows.every((r) => r.s3_key.startsWith("generated/u/")));
    });
    it("strips paths from the name", async () => {
        const { svc, rows } = docs();
        await svc.saveFile("u", null, "/workspace/outputs/../x/report.pdf", "application/pdf", Buffer.from("x"));
        assert.equal(rows[0].filename, "report.pdf");
    });
});
