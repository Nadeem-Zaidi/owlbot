import { PendingAnswers } from "../../infra/pending_answers";

// Commands an agent wants to run on the user's own computer, through the Gluon
// Bot desktop app. The server never runs them: the request goes to the chat
// stream, the desktop app asks the user in a native dialog, runs it there and
// posts the result back to /api/local-commands/:id, which settles the
// waiting tool call.
//
// Waiting requests: infra/pending_answers (this process, plus Redis across servers).

export const LOCAL_SHELLS = ["powershell", "cmd", "bash"] as const;
export type LocalShell = (typeof LOCAL_SHELLS)[number];

export type LocalCommandRequest = {
    requestId: string;
    command: string;
    shell: LocalShell;
    cwd: string | null;
    reason: string;
    timeoutMinutes: number;
};

export type LocalCommandResult =
    | { status: "ran"; exitCode: number | null; stdout: string; stderr: string; timedOut: boolean; durationMs: number }
    | { status: "denied" }
    | { status: "unavailable"; message: string }
    // No answer in time, or the chat was stopped.
    | { status: "expired" }
    | { status: "cancelled" };

// Time the user has to answer the dialog, on top of the command's own limit.
export const APPROVAL_WINDOW_MS = 10 * 60_000;
// Per stream, as posted by the desktop app (it caps output the same way).
export const MAX_POSTED_OUTPUT = 100_000;

export class LocalCommandError extends Error {
    constructor(message: string, public readonly status = 400) {
        super(message);
    }
}

export class LocalCommandBroker {
    private answers = new PendingAnswers<LocalCommandResult>("local-command", { expired: { status: "expired" }, cancelled: { status: "cancelled" } });

    // Sends the request (through `emit`) and waits for the desktop's answer.
    // Never throws: a timeout or Stop settles as expired/cancelled.
    async request(
        userId: string,
        input: Omit<LocalCommandRequest, "requestId">,
        emit: (event: { type: string } & Record<string, unknown>) => void,
        signal?: AbortSignal,
    ): Promise<LocalCommandResult> {
        const waitMs = APPROVAL_WINDOW_MS + input.timeoutMinutes * 60_000 + 30_000;
        const { id, answer } = this.answers.open(userId, waitMs, signal);
        emit({ type: "local_command_request", request: { requestId: id, ...input } });
        return answer;
    }

    // The desktop app's answer. Only the user who started the chat can answer.
    async answer(userId: string, requestId: string, body: unknown): Promise<{ ok: true }> {
        const result = parseResult(body);
        if (!(await this.answers.settle(userId, requestId, result))) throw new LocalCommandError("This request has expired or was already answered", 404);
        return { ok: true };
    }

    // Requests waiting in this process (tests, shutdown).
    get size(): number {
        return this.answers.size;
    }
}

const cap = (v: unknown) => (typeof v === "string" ? v : "").slice(0, MAX_POSTED_OUTPUT);

function parseResult(b: any): LocalCommandResult {
    switch (b?.status) {
        case "ran":
            return {
                status: "ran",
                exitCode: Number.isInteger(b.exitCode) ? b.exitCode : null,
                stdout: cap(b.stdout),
                stderr: cap(b.stderr),
                timedOut: b.timedOut === true,
                durationMs: Number.isFinite(b.durationMs) ? Math.max(0, Math.round(b.durationMs)) : 0,
            };
        case "denied":
            return { status: "denied" };
        case "unavailable":
            return { status: "unavailable", message: typeof b.message === "string" ? b.message.slice(0, 300) : "Local commands aren't available here." };
        default:
            throw new LocalCommandError('status must be "ran", "denied" or "unavailable"');
    }
}
