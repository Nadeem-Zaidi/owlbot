import { spawn } from "node:child_process";

// git (run without a shell) and the GitHub REST API, for coding tasks.
// The token is only ever in the remote URL and the Authorization header,
// and is scrubbed from any error text.

export class GitError extends Error {
    constructor(message: string, public status = 502) {
        super(message);
    }
}

export const REPO_NAME = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const scrub = (text: string, token: string) => (token ? text.split(token).join("***") : text).replace(/x-access-token:[^@\s]+@/g, "x-access-token:***@");

export function git(args: string[], o: { cwd: string; token?: string; env: NodeJS.ProcessEnv; signal?: AbortSignal; timeoutMs?: number }): Promise<string> {
    return new Promise((resolve, reject) => {
        const child = spawn("git", args, { cwd: o.cwd, env: { ...o.env, GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "echo" }, windowsHide: true, signal: o.signal });
        let out = "";
        let err = "";
        child.stdout.on("data", (d) => { out += d; });
        child.stderr.on("data", (d) => { err += d; });
        const timer = setTimeout(() => child.kill("SIGTERM"), o.timeoutMs ?? 5 * 60_000);
        child.on("error", (e) => { clearTimeout(timer); reject(new GitError(scrub(`git ${args[0]} failed: ${e.message}`, o.token ?? ""))); });
        child.on("close", (code) => {
            clearTimeout(timer);
            if (code === 0) resolve(out);
            else reject(new GitError(scrub(`git ${args[0]} failed: ${(err || out).trim().slice(-800)}`, o.token ?? "")));
        });
    });
}

export const remoteUrl = (repo: string, token: string) => `https://x-access-token:${encodeURIComponent(token)}@github.com/${repo}.git`;

export type GitHub = {
    repoInfo(repo: string, token: string): Promise<{ defaultBranch: string; canPush: boolean }>;
    createPr(repo: string, token: string, pr: { title: string; body: string; head: string; base: string }): Promise<{ number: number; url: string }>;
    mergePr(repo: string, token: string, number: number): Promise<void>;
    closePr(repo: string, token: string, number: number): Promise<void>;
    prFiles(repo: string, token: string, number: number): Promise<{ filename: string; status: string; additions: number; deletions: number; patch?: string }[]>;
};

// The real GitHub API (tests pass a fake).
export function githubApi(fetchFn: typeof fetch = fetch): GitHub {
    const call = async <T>(token: string, method: string, path: string, body?: unknown): Promise<T> => {
        const res = await fetchFn(`https://api.github.com${path}`, {
            method,
            headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "owlbot", ...(body ? { "Content-Type": "application/json" } : {}) },
            body: body ? JSON.stringify(body) : undefined,
            signal: AbortSignal.timeout(30_000),
        });
        if (!res.ok) {
            let message = `GitHub answered ${res.status}`;
            try { const j = await res.json() as any; message = `${message}: ${j?.message ?? ""}${j?.errors?.[0]?.message ? ` (${j.errors[0].message})` : ""}`; } catch { /* not JSON */ }
            throw new GitError(res.status === 401 ? "GitHub rejected the token. Connect the repository again with a valid token." : message, res.status === 404 ? 404 : 502);
        }
        return (res.status === 204 ? undefined : await res.json()) as T;
    };
    return {
        async repoInfo(repo, token) {
            const r = await call<{ default_branch: string; permissions?: { push?: boolean } }>(token, "GET", `/repos/${repo}`);
            return { defaultBranch: r.default_branch, canPush: r.permissions?.push === true };
        },
        async createPr(repo, token, pr) {
            const r = await call<{ number: number; html_url: string }>(token, "POST", `/repos/${repo}/pulls`, pr);
            return { number: r.number, url: r.html_url };
        },
        async mergePr(repo, token, number) {
            await call(token, "PUT", `/repos/${repo}/pulls/${number}/merge`, { merge_method: "squash" });
        },
        async closePr(repo, token, number) {
            await call(token, "PATCH", `/repos/${repo}/pulls/${number}`, { state: "closed" });
        },
        async prFiles(repo, token, number) {
            return call(token, "GET", `/repos/${repo}/pulls/${number}/files?per_page=100`);
        },
    };
}
