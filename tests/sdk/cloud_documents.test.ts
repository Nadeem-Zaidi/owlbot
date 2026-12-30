// Word documents saved to the user's cloud storage through the SDK
// (gluon.documents.createWord / gluon.storage.download): the real router,
// CloudFiles and SDK client; an in-memory store and a fake Word builder.
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import type { AddressInfo } from "node:net";
import { createSdkRouter } from "../../src/routes/sdk_routes";
import { CloudFiles, cleanFolder } from "../../src/core/documents/cloud_files";
import { DocumentError } from "../../src/core/documents/document_service";
import { Gluon, GluonError } from "../../sdk/typescript/src/index";
import type { IFileStore } from "../../src/interfaces/ifilestore";

const U = "user-1";
const KEY = "sk-gluon-v1-docs";

function memoryStore() {
    const files = new Map<string, Buffer>();
    const store: Partial<IFileStore> = {
        list: async (prefix) => ({ folders: [], files: [...files.keys()].filter((k) => k.startsWith(prefix) && !k.slice(prefix.length).includes("/")).map((key) => ({ key })) }),
        upload: async (list, prefix = "") => { for (const f of list) files.set(prefix + f.originalname, f.buffer); },
        readStream: async (key) => {
            const b = files.get(key);
            if (!b) throw Object.assign(new Error("NoSuchKey"), { name: "NoSuchKey" });
            return (async function* () { yield b; })();
        },
    };
    return { files, store: store as IFileStore };
}

describe("SDK: Word documents in cloud storage", () => {
    let base: string;
    let server: import("node:http").Server;
    const mem = memoryStore();
    const built: any[] = [];
    let indexFails = false;

    before(async () => {
        const app = express();
        const cloud = new CloudFiles(mem.store, async (file, prefix) => {
            if (indexFails) return { status: "failed", error: "Indexing failed: embeddings down" };
            await mem.store.upload([file], prefix);
            return { status: "uploaded", sections: 3 };
        });
        app.use("/api/sdk", createSdkRouter({
            authenticate: async (t) => (t === KEY ? { id: "k1", user_id: U, disabled: false } : null),
            messages: { createSession: async () => ({ id: "c1" }) },
            models: { listFor: async () => ({ providers: [], defaultProvider: null }) },
            agents: { list: async () => [] },
            sessionLink: async () => null,
            runtime: { prepare: async () => { throw new Error("not used"); } } as any,
            documents: {
                buildWord: async (_u, args: any) => {
                    if (args.markdown.includes("BAD")) throw new DocumentError("That table has no rows.");
                    built.push(args);
                    return { buffer: Buffer.from(`DOCX:${args.title}`), filename: `${args.filename ?? args.title}.docx`, mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" };
                },
            },
            cloudFiles: cloud,
        }));
        server = app.listen(0);
        base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });
    after(() => server.close());

    const gluon = () => new Gluon({ apiKey: KEY, baseUrl: base });

    it("saves a Word document to the Gluon folder of the user's storage", async () => {
        const f = await gluon().documents.createWord({ title: "Page notes", markdown: "# Notes\n\n- one" });
        assert.deepEqual(f, { key: `${U}/Gluon/Page notes.docx`, filename: "Page notes.docx", folder: "Gluon", size: "DOCX:Page notes".length, indexed: true });
        assert.equal(mem.files.get(f.key)?.toString(), "DOCX:Page notes");
        assert.equal(built[0].markdown, "# Notes\n\n- one");
    });

    it("picks a free name instead of overwriting, and honours the folder", async () => {
        const again = await gluon().documents.createWord({ title: "Page notes", markdown: "x" });
        assert.equal(again.filename, "Page notes (2).docx");
        const nested = await gluon().documents.createWord({ title: "T", markdown: "x", folder: "Gluon/Research", filename: "Summary" });
        assert.equal(nested.key, `${U}/Gluon/Research/Summary.docx`);
    });

    it("keeps the file when indexing fails", async () => {
        indexFails = true;
        try {
            const f = await gluon().documents.createWord({ title: "Unindexed", markdown: "x" });
            assert.equal(f.indexed, false);
            assert.ok(mem.files.has(f.key));
        } finally {
            indexFails = false;
        }
    });

    it("downloads a saved file by its key", async () => {
        const { filename, data } = await gluon().storage.download(`${U}/Gluon/Page notes.docx`);
        assert.equal(filename, "Page notes.docx");
        assert.equal(Buffer.from(data).toString(), "DOCX:Page notes");
    });

    it("refuses bad input, other users' files and missing files", async () => {
        const fails = async (p: Promise<unknown>, status: number, re: RegExp) => {
            const err = await p.then(() => null, (e) => e);
            assert.ok(err instanceof GluonError, `expected an error, got ${err}`);
            assert.equal(err.status, status);
            assert.match(err.message, re);
        };
        await fails(gluon().documents.createWord({ title: "", markdown: "x" }), 400, /title/);
        await fails(gluon().documents.createWord({ title: "T", markdown: " " }), 400, /markdown/);
        await fails(gluon().documents.createWord({ title: "T", markdown: "BAD" }), 400, /no rows/);
        await fails(gluon().documents.createWord({ title: "T", markdown: "x", folder: "../other-user" }), 400, /folder name/);
        await fails(gluon().storage.download("other-user/Gluon/x.docx"), 403, /your storage/);
        await fails(gluon().storage.download(`${U}/../other-user/x.docx`), 403, /your storage/);
        await fails(gluon().storage.download(`${U}/Gluon/nope.docx`), 404, /No such file/);
        await fails(new Gluon({ apiKey: "sk-gluon-v1-wrong", baseUrl: base }).documents.createWord({ title: "T", markdown: "x" }), 401, /API key/);
    });

    it("cleanFolder", () => {
        assert.equal(cleanFolder(undefined), "Gluon");
        assert.equal(cleanFolder(" Gluon / Notes "), "Gluon/Notes");
        assert.throws(() => cleanFolder("a/./b"), /isn't a usable/);
        assert.throws(() => cleanFolder("a/b/c/d/e"), /1 to 4/);
        assert.throws(() => cleanFolder("x<y"), /isn't a usable/);
    });
});
