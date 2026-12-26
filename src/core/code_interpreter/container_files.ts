import type { Request, Response } from "express";

// Files the OpenAI code interpreter wrote inside its container, proxied to
// the user because fetching them needs the server's OpenAI key.
//
// Two rules keep that key from reaching anything else:
//  - ids must look like OpenAI's own (cntr_…, cfile_…). Express decodes %2F
//    in route params, so a raw "../../files" would otherwise walk the URL
//    out of /containers and onto any OpenAI endpoint (e.g. /v1/files).
//  - the container must appear in one of the user's own chats, so nobody
//    can fetch another user's files by guessing or copying ids.

const CONTAINER_ID = /^cntr_[A-Za-z0-9]{1,128}$/;
const FILE_ID = /^cfile_[A-Za-z0-9]{1,128}$/;

export const isContainerId = (id: string) => CONTAINER_ID.test(id);
export const isContainerFileId = (id: string) => FILE_ID.test(id);

// Only for ids already checked above; encoding is a second safety net.
export function containerFileUrl(containerId: string, fileId: string, content = false): string {
    const base = `https://api.openai.com/v1/containers/${encodeURIComponent(containerId)}/files/${encodeURIComponent(fileId)}`;
    return content ? `${base}/content` : base;
}

export interface ContainerFileDeps {
    apiKey: string;
    // True when the container shows up in one of this user's chats.
    ownsContainer: (userId: string, containerId: string) => Promise<boolean>;
    fetch?: typeof fetch;
}

export function createContainerFileHandler(deps: ContainerFileDeps) {
    const doFetch = deps.fetch ?? fetch;
    return async (req: Request, res: Response) => {
        const containerId = String(req.params.containerId ?? "");
        const fileId = String(req.params.fileId ?? "");
        if (!isContainerId(containerId) || !isContainerFileId(fileId)) {
            return res.status(400).json({ message: "Invalid file reference" });
        }
        // Same answer as an expired file, so ids of other users' files can't be probed.
        const notFound = () => res.status(404).json({
            message: "This file is no longer available — code interpreter containers expire after 20 minutes of inactivity.",
        });
        if (!(await deps.ownsContainer(req.user!.sub, containerId))) return notFound();

        const headers = { Authorization: `Bearer ${deps.apiKey}` };

        // The content endpoint returns raw bytes with no filename, so ask for
        // metadata first, only for a readable Content-Disposition.
        let filename = fileId;
        try {
            const metaRes = await doFetch(containerFileUrl(containerId, fileId), { headers });
            if (metaRes.ok) {
                const meta: any = await metaRes.json();
                if (meta?.path) filename = String(meta.path).split("/").pop() || filename;
            }
        } catch {
            // best-effort — fall through with the file id as the filename
        }

        const contentRes = await doFetch(containerFileUrl(containerId, fileId, true), { headers });
        if (!contentRes.ok || !contentRes.body) {
            if (contentRes.status === 404) return notFound();
            return res.status(502).json({ message: "Failed to fetch the file from OpenAI." });
        }

        res.setHeader("Content-Type", contentRes.headers.get("content-type") ?? "application/octet-stream");
        res.setHeader("X-File-Name", encodeURIComponent(filename));
        res.setHeader("Content-Disposition", `inline; filename="${filename.replace(/["\\\r\n]/g, "")}"`);
        // Never let the browser treat a generated file as something to run on this origin.
        res.setHeader("X-Content-Type-Options", "nosniff");

        const reader = contentRes.body.getReader();
        req.on("close", () => { reader.cancel().catch(() => {}); });
        try {
            while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                res.write(Buffer.from(value));
            }
        } finally {
            res.end();
        }
    };
}
