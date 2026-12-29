import { IFileStore } from "../../interfaces/ifilestore";

// Files the SDK saves to a user's cloud storage: the Storage page's folder
// (<userId>/…), indexed into their knowledge base like an upload. The
// browser extension saves its Word documents here.

export type SavedFile = { key: string; filename: string; folder: string; size: number; indexed: boolean };
type Ingest = (file: { buffer: Buffer; originalname: string; mimetype: string }, prefix: string) => Promise<{ status: "uploaded"; sections?: number } | { status: "failed"; error: string }>;

export class CloudFileError extends Error {
    constructor(message: string, public status = 400) {
        super(message);
    }
}

const MAX_DEPTH = 4;

// "Owl Bot/Pages" → "Owl Bot/Pages". Letters, numbers, spaces and - _ . ( )
// only, no "." or ".." parts, at most 4 levels.
export function cleanFolder(raw: unknown, fallback = "Owl Bot"): string {
    const text = typeof raw === "string" && raw.trim() ? raw.trim() : fallback;
    const parts = text.split(/[\\/]+/).map((p) => p.trim()).filter(Boolean);
    if (!parts.length || parts.length > MAX_DEPTH) throw new CloudFileError(`folder must be 1 to ${MAX_DEPTH} folder names, e.g. "Owl Bot/Notes".`);
    for (const p of parts) {
        if (p === "." || p === ".." || !/^[\p{L}\p{N} _\-.()&,']{1,60}$/u.test(p)) throw new CloudFileError(`"${p}" isn't a usable folder name.`);
    }
    return parts.join("/");
}

export class CloudFiles {
    constructor(private storage: IFileStore, private ingest: Ingest) {}

    // Saves the file (a free name: "Report (2).docx" when "Report.docx" exists) and indexes it.
    async save(userId: string, rawFolder: unknown, file: { buffer: Buffer; filename: string; mime: string }): Promise<SavedFile> {
        const folder = cleanFolder(rawFolder);
        const prefix = `${userId}/${folder}/`;
        const filename = await this.freeName(prefix, file.filename);
        const upload = { buffer: file.buffer, originalname: filename, mimetype: file.mime };
        const outcome = await this.ingest(upload, prefix);
        let indexed = outcome.status === "uploaded" && (outcome.sections ?? 0) > 0;
        if (outcome.status === "failed") {
            // Indexing failed before the upload: keep the file anyway, just unsearchable.
            if (!/^Indexing failed/.test(outcome.error)) throw new CloudFileError(`Couldn't save the file: ${outcome.error}`, 502);
            await this.storage.upload([upload], prefix);
            indexed = false;
        }
        return { key: prefix + filename, filename, folder, size: file.buffer.length, indexed };
    }

    // A file of the user's storage (null: not there).
    async read(userId: string, rawKey: unknown): Promise<{ buffer: Buffer; filename: string } | null> {
        const key = typeof rawKey === "string" ? rawKey.trim() : "";
        if (!key.startsWith(`${userId}/`) || key.includes("..") || key.endsWith("/")) throw new CloudFileError("key must be a file in your storage.", 403);
        try {
            const parts: Buffer[] = [];
            for await (const part of await this.storage.readStream(key)) parts.push(Buffer.from(part));
            return { buffer: Buffer.concat(parts), filename: key.split("/").pop()! };
        } catch (err) {
            if (/NoSuchKey|NotFound|404/i.test(String((err as any)?.name ?? "") + String((err as Error)?.message ?? ""))) return null;
            throw err;
        }
    }

    private async freeName(prefix: string, filename: string): Promise<string> {
        const taken = new Set<string>();
        let token: string | undefined;
        do {
            const page = await this.storage.list(prefix, token, { delimiter: "/" });
            for (const f of page.files) taken.add((f.key.split("/").pop() ?? "").toLowerCase());
            token = page.nextToken;
        } while (token && taken.size < 5000);
        if (!taken.has(filename.toLowerCase())) return filename;
        const dot = filename.lastIndexOf(".");
        const [base, ext] = dot > 0 ? [filename.slice(0, dot), filename.slice(dot)] : [filename, ""];
        for (let n = 2; n < 1000; n++) {
            const name = `${base} (${n})${ext}`;
            if (!taken.has(name.toLowerCase())) return name;
        }
        return `${base} (${Date.now()})${ext}`;
    }
}
