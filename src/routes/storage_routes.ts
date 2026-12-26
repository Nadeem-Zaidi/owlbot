import multer from "multer";
import type { NextFunction, Request, Response } from "express";
import { kbScope } from "../core/workspaces/workspace_context";
import { IFileStore, ListResult } from "../interfaces/ifilestore";
import { BaseRouter } from "./base_router";
import { Embedder } from "../database/vector_db/embedding";
import { KnowledgeBase } from "../service/knowledge_base";

const upload = multer({
    storage: multer.memoryStorage(),
    limits: {
        fileSize: 100 * 1024 * 1024,
        files: 20,
    },
});

// Files are held in memory until stored, so cap the whole request, not only
// each file: 20 x 100 MB per request would let a few requests exhaust RAM.
// Browsers always send Content-Length with a form upload.
const MAX_UPLOAD_BYTES = Number(process.env.MAX_UPLOAD_MB ?? 200) * 1024 * 1024;
const uploadSizeLimit = (req: Request, res: Response, next: NextFunction) => {
    const length = Number(req.headers["content-length"]);
    if (!req.headers["content-length"] || !Number.isFinite(length)) return res.status(411).json({ message: "Upload size is required" });
    if (length > MAX_UPLOAD_BYTES) return res.status(413).json({ message: `Uploads are limited to ${Math.round(MAX_UPLOAD_BYTES / 1024 / 1024)} MB at a time` });
    next();
};

const MAX_CONCURRENT_FILE_OPS = 5;
// Indexing embeds every chunk, so keep fewer in flight than plain uploads.
const MAX_CONCURRENT_INDEX = 2;
const MAX_INDEX_PER_REQUEST = 200;

export class StorageRoutes extends BaseRouter<IFileStore> {
    constructor(storage: IFileStore, private embedder: Embedder, private kb: KnowledgeBase) {
        super("/storage", storage);
    }

    registerRouter(): void {
        // Every route works on the active space's knowledge base: the team's
        // shared folder in a workspace (X-Workspace-Id), the user's own otherwise.

        // Documents indexed in the knowledge base (one row per file).
        this.router.get("/documents", this.asyncHandler(async (req, res) => {
            const documents = await this.kb.listDocuments(kbScope(req));
            return res.status(200).json({ documents });
        }));

        // Full text of one indexed document, for "explain this document".
        this.router.get("/document_content", this.asyncHandler(async (req, res) => {
            const raw = typeof req.query.key === "string" ? req.query.key : "";
            let doc;
            try {
                doc = await this.kb.readDocument(kbScope(req), raw);
            } catch (err) {
                return res.status(400).json({ message: err instanceof Error ? err.message : "Invalid document key" });
            }
            if (!doc) {
                const name = raw.split("/").pop() || raw;
                return res.status(404).json({ message: `"${name}" isn't in your knowledge base anymore.` });
            }
            return res.status(200).json(doc);
        }));

        this.router.get("/list_files", this.asyncHandler(async (req, res, next) => {
            try {
                const continuationToken = req.query.continuationToken as string | undefined;
                const search = (req.query.search as string | undefined)?.trim();
                const prefix = `${kbScope(req)}/`;

                // S3's ListObjectsV2 only supports a `Prefix` match (from the
                // start of the key), not an arbitrary substring search, so a
                // real search has to walk pages server-side and filter by
                // filename itself — see searchFiles(). This intentionally
                // returns a flat match list with no continuationToken rather
                // than trying to paginate search results the same way a plain
                // listing is paginated.
                if (search) {
                    const matches = await this.searchFiles(prefix, search);
                    return res.status(200).json({ files: await this.withRag(kbScope(req), matches), continuationToken: undefined });
                }

                const result = await this.service.list(prefix, continuationToken, { includeUrls: true });
                // IFileStore.list() returns { folders, files, nextToken } (see
                // ListResult) — the frontend's ListFilesResponse type and all of
                // storage.tsx's pager logic read `continuationToken`, a field
                // that never actually existed on this response. That mismatch
                // meant `hasNextPage` was always false after page 1, so "Next"
                // stayed disabled forever regardless of how many files existed.
                return res.status(200).json({
                    files: await this.withRag(kbScope(req), result.files),
                    continuationToken: result.nextToken,
                });
            } catch (error) {
                next(error);
            }
        }));

        // Builds the search index (RAG) for files already in storage — e.g.
        // files that were in the bucket before this server was installed.
        // Body: { keys: string[] } for specific files, or { all: true } for
        // every file of the user that isn't indexed yet.
        this.router.post("/index_files", this.asyncHandler(async (req, res) => {
            const userId = kbScope(req);
            const { keys, all } = req.body ?? {};
            let targets: string[];
            if (all === true) {
                targets = await this.unindexedKeys(userId);
            } else if (Array.isArray(keys) && keys.length > 0 && keys.every((k) => typeof k === "string")) {
                targets = [...new Set<string>(keys)];
            } else {
                return res.status(400).json({ message: "Send { keys: [...] } or { all: true }" });
            }
            if (targets.some((k) => !k.startsWith(`${userId}/`) || k.includes(".."))) {
                return res.status(403).json({ message: "You can only index files in this knowledge base" });
            }
            const remaining = Math.max(0, targets.length - MAX_INDEX_PER_REQUEST);
            targets = targets.slice(0, MAX_INDEX_PER_REQUEST);
            const results = await this.runWithConcurrency(targets, MAX_CONCURRENT_INDEX, (key) => this.kb.indexStoredFile(userId, key));
            const indexed = results.filter((r) => r.status === "indexed").length;
            return res.status(200).json({ indexed, failed: results.length - indexed, remaining, results });
        }));

        // Deletes files (and their search index) from the active knowledge
        // base. Only keys inside that folder are accepted; in a team
        // workspace only admins and the owner may delete.
        this.router.delete("/delete", this.asyncHandler(async (req, res) => {
            const keys = req.body?.keys;
            if (!Array.isArray(keys) || keys.length < 1 || keys.length > 1000 || !keys.every((key) => typeof key === "string")) {
                return res.status(400).json({ message: "keys must be a non-empty array of strings" });
            }
            const prefix = `${kbScope(req)}/`;
            if (keys.some((k: string) => !k.startsWith(prefix) || k.length === prefix.length || k.includes(".."))) {
                return res.status(403).json({ message: "You can only delete files in this knowledge base" });
            }
            if (req.workspace && req.workspace.role === "member") {
                return res.status(403).json({ message: "Only workspace admins can delete shared files" });
            }
            await this.service.delete(keys);
            try {
                await this.embedder.deleteBySourceFiles(keys);
            } catch (cleanupError) {
                // The files are gone; stale search entries are dropped on the next re-index.
                console.error(`[delete] failed to clean up vectors for keys:`, keys, cleanupError);
            }
            return res.status(200).json({ message: "Deleted successfully" });
        }))

        this.router.post(
            "/upload",
            uploadSizeLimit,
            upload.array("files"),
            this.asyncHandler(async (req, res, next) => {
                try {
                    const prefix = `${kbScope(req)}/`;
                    const files = (req.files as Express.Multer.File[] | undefined) ?? [];
                    if (!files.length) {
                        throw new Error("no files provided");
                    }

                    const outcomes = await this.runWithConcurrency(
                        files,
                        MAX_CONCURRENT_FILE_OPS,
                        (file) => this.kb.ingest(file, prefix)
                    );
                    const succeeded = outcomes.filter((o) => o.status === "uploaded").length;
                    const failed = outcomes.filter((o) => o.status === "failed");

                    return res.status(failed.length > 0 ? 207 : 200).json({
                        uploaded: succeeded,
                        failed: failed.length,
                        results: outcomes,
                    });
                } catch (error) {
                    next(error);
                }
            })
        );
    }


    // Server-side substring search over a user's files. S3 has no native
    // "contains" query, so this walks pages of the existing list() method —
    // exactly what the plain listing already uses — filtering each page by
    // filename as it goes, capped so one search can't turn into an unbounded
    // scan of a huge bucket.
    private readonly SEARCH_MAX_PAGES = 20;   // ~20,000 S3 keys scanned, worst case
    private readonly SEARCH_MAX_RESULTS = 200;

    private async searchFiles(prefix: string, search: string): Promise<ListResult["files"]> {
        const needle = search.toLowerCase();
        const matches: ListResult["files"] = [];
        let token: string | undefined;
        let pages = 0;

        do {
            const page = await this.service.list(prefix, token, { includeUrls: true });
            for (const file of page.files) {
                const displayName = (file.name ?? file.key).toLowerCase();
                if (displayName.includes(needle)) {
                    matches.push(file);
                    if (matches.length >= this.SEARCH_MAX_RESULTS) return matches;
                }
            }
            token = page.nextToken;
            pages += 1;
        } while (token && pages < this.SEARCH_MAX_PAGES);

        return matches;
    }


    private async withRag(userId: string, files: ListResult["files"]) {
        try {
            const statuses = await this.kb.ragStatuses(userId, files.map((f) => f.key));
            return files.map((f) => ({ ...f, rag: statuses.get(f.key) }));
        } catch (error) {
            // The file list still works if the vector DB is unreachable.
            console.error("[list_files] could not read the search-index status:", error);
            return files;
        }
    }

    // Every file of the user that can be indexed but isn't (Markdown copies
    // of other files are skipped — they are searchable through the original).
    private async unindexedKeys(userId: string): Promise<string[]> {
        const prefix = `${userId}/`;
        const keys: string[] = [];
        let token: string | undefined;
        let pages = 0;
        do {
            const page = await this.service.list(prefix, token);
            keys.push(...page.files.map((f) => f.key));
            token = page.nextToken;
            pages += 1;
        } while (token && pages < this.SEARCH_MAX_PAGES);
        const statuses = await this.kb.ragStatuses(userId, keys);
        return keys.filter((k) => statuses.get(k)?.status === "not_indexed");
    }

    private async runWithConcurrency<T, R>(
        items: T[],
        limit: number,
        fn: (item: T) => Promise<R>
    ): Promise<R[]> {
        const results: R[] = new Array(items.length);
        let cursor = 0;
        const worker = async (): Promise<void> => {
            while (true) {
                const index = cursor++;
                if (index >= items.length) return;
                results[index] = await fn(items[index]);
            }
        };
        await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
        return results;
    }
}