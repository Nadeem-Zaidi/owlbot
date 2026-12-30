import type { AgentRepository } from "../../repository/agent_repository";
import type { AppRepository } from "../../repository/app_repository";
import type { StudioRepository } from "../../repository/studio_repository";
import type { AgentService } from "../../service/agents/agent_service";
import type { MessageService } from "../../service/message_service";
import type { StudioService } from "../studio/studio_service";
import { AppError, AppTarget, inputText, parseApp, parseTarget } from "./app_rules";

const AGENT_TIMEOUT_MS = 5 * 60_000;
const MAX_RUNS_PER_USER = 3;   // per process; stops a looping page from piling up model calls

type Deps = {
    repo: Pick<AppRepository, "list" | "get" | "bySlug" | "create" | "update" | "remove">;
    agentRepo: Pick<AgentRepository, "getAgent">;
    agents: Pick<AgentService, "runOnce">;
    studioRepo: Pick<StudioRepository, "get">;
    studio: Pick<StudioService, "run">;
    messages: Pick<MessageService, "createSession" | "deleteSession">;
};

// An agent's answer comes back directly; an Agent Studio run continues in the
// background and is followed through /api/pipelines/runs/:id.
export type AppRunResult =
    | { status: "succeeded" | "failed"; output: string; error: string | null }
    | { status: string; run_id: number };

// Custom Apps are private: only the owner can open one, and its runs use the
// owner's access and token quota.
export class AppService {
    private running = new Map<string, number>();

    constructor(private deps: Deps) {}

    async list(userId: string) {
        const rows = await this.deps.repo.list(userId);
        return Promise.all(rows.map(async (a) => ({ ...a, target_name: await this.targetName(userId, a) })));
    }

    async get(userId: string, id: string) {
        const app = await this.deps.repo.get(id, userId);
        if (!app) throw new AppError("App not found", 404);
        return app;
    }

    async open(userId: string, slug: string) {
        const app = await this.deps.repo.bySlug(slug.toLowerCase(), userId);
        if (!app) throw new AppError("App not found", 404);
        return app;
    }

    async create(userId: string, body: any) {
        const input = parseApp(body);
        await this.requireTarget(userId, input);
        const app = await this.deps.repo.create(userId, input);
        if (!app) throw this.taken(input.slug);
        return app;
    }

    async update(userId: string, id: string, body: any) {
        const { kind } = await this.get(userId, id);
        const input = parseApp({ ...body, kind });
        await this.requireTarget(userId, input);
        const app = await this.deps.repo.update(id, userId, input);
        if (!app) throw this.taken(input.slug);
        return app;
    }

    async remove(userId: string, id: string) {
        if (!(await this.deps.repo.remove(id, userId))) throw new AppError("App not found", 404);
    }

    // Checks everything that can be refused up front, then returns the run
    // itself, so the route can answer 4xx before it starts streaming.
    async prepareRun(userId: string, id: string, input: unknown) {
        return this.prepare(userId, await this.get(userId, id), input);
    }

    // The editor's live preview: the chosen target, before the app is saved.
    async preparePreview(userId: string, body: any) {
        return this.prepare(userId, parseTarget(body), body?.input);
    }

    private async prepare(userId: string, target: AppTarget, rawInput: unknown): Promise<(signal: AbortSignal) => Promise<AppRunResult>> {
        const input = inputText(rawInput);
        if (target.target_type === "studio") {
            await this.requireTarget(userId, target);
            const run = await this.deps.studio.run(userId, target.target_id, input);
            return async () => ({ status: run.status, run_id: run.id });
        }
        if (!input.trim()) throw new AppError("The app sent nothing — pass the user's input to gluon.run(…)");
        const agent = await this.deps.agentRepo.getAgent(target.target_id, userId);
        if (!agent) throw this.missing(target);
        const active = this.running.get(userId) ?? 0;
        if (active >= MAX_RUNS_PER_USER) throw new AppError("Your apps already have several runs in progress — wait for one to finish", 429);
        this.running.set(userId, active + 1);

        return async (signal) => {
            let sessionId: string | null = null;
            try {
                // A throwaway chat (hidden from the sidebar), like "Test this step".
                sessionId = (await this.deps.messages.createSession(userId, "pipeline", `🧩 App · ${agent.name}`)).id;
                const r = await this.deps.agents.runOnce(agent, userId, sessionId, input, AbortSignal.any([signal, AbortSignal.timeout(AGENT_TIMEOUT_MS)]));
                return { status: r.error ? "failed" : "succeeded", output: r.text, error: r.error };
            } finally {
                const left = (this.running.get(userId) ?? 1) - 1;
                if (left > 0) this.running.set(userId, left); else this.running.delete(userId);
                if (sessionId) await this.deps.messages.deleteSession(sessionId, userId).catch(() => {});
            }
        };
    }

    private async targetName(userId: string, t: AppTarget): Promise<string | null> {
        const row = t.target_type === "agent" ? await this.deps.agentRepo.getAgent(t.target_id, userId) : await this.deps.studioRepo.get(t.target_id, userId);
        return row?.name ?? null;
    }

    private async requireTarget(userId: string, t: AppTarget) {
        if ((await this.targetName(userId, t)) === null) throw this.missing(t);
    }

    private missing(t: AppTarget) {
        return new AppError(`The ${t.target_type === "agent" ? "agent" : "Agent Studio project"} this app talks to doesn't exist any more, or you can't use it — choose another one in the app's editor`, 409);
    }

    private taken(slug: string) {
        return new AppError(`/${slug} is already taken — choose another address`, 409);
    }
}
