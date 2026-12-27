// Self-improving agents: feedback → test cases → a scored proposal → approve / undo.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ImproveService, expectationFor, parseJsonReply } from "../../src/core/improve/improve_service";

function setup(opts: { optimizer?: (instructions: string) => string } = {}) {
    let n = 0;
    const id = () => `id${++n}`;
    const agent: any = { id: "a1", user_id: "owner", name: "Support bot", instructions: "Answer support questions." };
    const db = { feedback: [] as any[], cases: [] as any[], improvements: [] as any[], auto: false, sessions: new Set<string>() };
    const notes: string[] = [];
    const repo = {
        addFeedback: async (f: any) => { const r = { ...f, id: id(), created_at: new Date() }; db.feedback.push(r); return r; },
        listFeedback: async () => db.feedback,
        listCases: async () => db.cases,
        getCase: async (cid: string) => db.cases.find((c) => c.id === cid) ?? null,
        addCase: async (c: any) => { const r = { ...c, id: id(), enabled: true, created_at: new Date(Date.now() + n) }; db.cases.push(r); return r; },
        updateCase: async (cid: string, c: any) => { const r = db.cases.find((x) => x.id === cid); Object.assign(r, c); return r; },
        deleteCase: async (cid: string) => { db.cases = db.cases.filter((c) => c.id !== cid); },
        addImprovement: async (i: any) => { const r = { ...i, id: id(), status: "running" }; db.improvements.push(r); return r; },
        finishImprovement: async (iid: string, f: any) => { Object.assign(db.improvements.find((i) => i.id === iid), f); },
        decide: async (iid: string, status: string) => { db.improvements.find((i) => i.id === iid).status = status; },
        getImprovement: async (iid: string) => db.improvements.find((i) => i.id === iid) ?? null,
        listImprovements: async () => db.improvements,
        setInstructions: async (_a: string, text: string) => { agent.instructions = text; },
        setAutoImprove: async (_a: string, on: boolean) => { db.auto = on; },
        autoImprove: async () => db.auto,
        dueForImprovement: async () => (db.auto ? [{ agent_id: "a1", user_id: "owner" }] : []),
    };
    // The agent cites sources only when its instructions say so.
    const runOnce = async (a: any, _u: string, sid: string, prompt: string) => {
        assert.ok(db.sessions.has(sid), "test runs happen in a scratch chat");
        return { text: /cite/i.test(a.instructions) ? `${prompt} → answer [source: KB]` : `${prompt} → answer`, error: null };
    };
    // One fake model plays judge and optimizer, by the system prompt it gets.
    const llm: any = {
        async *chatStream(messages: any[], _u: string, _s: string, _k: string, _sig: AbortSignal, _m: string, run: any) {
            const prompt = messages[0].content[0].text as string;
            let reply: string;
            if (run.systemPrompt.includes("You check whether")) {
                const answer = prompt.match(/Answer:\n<<<\n([\s\S]*?)\n>>>/)![1];
                const expectation = prompt.match(/Expectation:\n<<<\n([\s\S]*?)\n>>>/)![1];
                const cited = answer.includes("[source");
                const pass = /must cite/i.test(expectation) ? cited : /doesn't cite/i.test(expectation) ? !cited : true;
                reply = `Sure: {"pass": ${pass}, "reason": "${pass ? "ok" : "no source cited"}"}`;
            } else {
                const current = prompt.match(/## Current instructions\n<<<\n([\s\S]*?)\n>>>/)![1];
                reply = JSON.stringify({ instructions: (opts.optimizer ?? ((i) => `${i}\nAlways cite your sources.`))(current), rationale: "Added a rule to cite sources." });
            }
            yield { type: "message", role: "assistant", content: [{ type: "text", text: reply }] };
        },
    };
    const service = new ImproveService({
        repo: repo as any,
        agents: {
            get: async (aid, userId) => (aid === "a1" && (userId === "owner" || userId === "teammate") ? agent : null),
            agentIdForSession: async (sid) => (sid === "chat-with-agent" ? "a1" : null),
            runOnce: runOnce as any,
        },
        sessions: {
            create: async () => { const s = id(); db.sessions.add(s); return s; },
            remove: async (s) => { db.sessions.delete(s); },
        },
        model: async () => ({ llm, model: "judge-model" }),
        notify: async (_u, text) => { notes.push(text); },
    });
    const finished = async () => {
        for (let i = 0; i < 200 && db.improvements.some((r) => r.status === "running"); i++) await new Promise((r) => setTimeout(r, 5));
        return db.improvements.at(-1);
    };
    return { service, db, agent, notes, finished };
}

describe("self-improving agents", () => {
    it("turns 👍/👎 into test cases", async () => {
        const { service, db } = setup();
        await assert.rejects(service.feedback("owner", { sessionId: "plain-chat", rating: 1, question: "q", answer: "a" }), /one of your agents/);
        await assert.rejects(service.feedback("owner", { sessionId: "chat-with-agent", rating: 0, question: "q", answer: "a" }), /rating/);
        const down = await service.feedback("owner", { sessionId: "chat-with-agent", rating: -1, question: "Refund policy?", answer: "30 days.", comment: "Must cite the policy source" });
        assert.equal(down.testCase!.expectation, "Must cite the policy source");
        assert.equal(down.feedback.agent_id, "a1");
        const up = await service.feedback("owner", { sessionId: "chat-with-agent", rating: 1, question: "Hours?", answer: "9 to 5." });
        assert.match(up.testCase!.expectation, /approved[\s\S]*9 to 5/);
        assert.equal(db.cases.length, 2);
        assert.match(expectationFor(-1, "bad", null), /better than this answer/);
        assert.deepEqual(parseJsonReply('ok {"a": 1} done'), { a: 1 });
        assert.equal(parseJsonReply("no json"), null);
    });

    it("proposes better instructions, and the owner approves or undoes them", async () => {
        const { service, db, agent, notes, finished } = setup();
        await assert.rejects(service.start("owner", "a1"), /no test cases/);
        await service.addCase("owner", "a1", { input: "Refund policy?", expectation: "Must cite the source" });
        await service.addCase("owner", "a1", { input: "Hours?", expectation: "Says the opening hours" });
        await assert.rejects(service.addCase("teammate", "a1", { input: "x", expectation: "y" }), /Only the agent's owner/);

        const row = await service.start("owner", "a1");
        assert.equal(row.status, "running");
        await assert.rejects(service.start("owner", "a1"), /already going/);
        const done = await finished();
        assert.equal(done.status, "proposed", done.error);
        assert.equal(done.before.passed, 1);
        assert.equal(done.after.passed, 2);
        assert.match(done.new_instructions, /Always cite your sources/);
        assert.equal(db.sessions.size, 0, "scratch chats are removed");
        assert.match(notes[0], /Support bot.*2\/2.*was 1\/2/);
        assert.equal(agent.instructions, "Answer support questions.", "nothing changes before approval");

        assert.deepEqual(await service.decide("owner", done.id, "approve"), { status: "approved" });
        assert.match(agent.instructions, /Always cite your sources/);
        await assert.rejects(service.decide("owner", done.id, "approve"), /already decided/);
        assert.deepEqual(await service.decide("owner", done.id, "undo"), { status: "undone" });
        assert.equal(agent.instructions, "Answer support questions.");
    });

    it("doesn't propose a change that breaks a passing case, or approve stale proposals", async () => {
        // The "fix" cites sources but drops the original rule, so a case that passed now fails.
        const s = setup({ optimizer: () => "Always cite your sources. Never mention opening hours." });
        await s.service.addCase("owner", "a1", { input: "Refund policy?", expectation: "Must cite the source" });
        await s.service.addCase("owner", "a1", { input: "Hours?", expectation: "Says the opening hours, and doesn't cite anything" });
        await s.service.start("owner", "a1");
        assert.equal((await s.finished()).status, "no_improvement");

        const t = setup();
        await t.service.addCase("owner", "a1", { input: "Refund policy?", expectation: "Must cite the source" });
        await t.service.start("owner", "a1");
        const proposal = await t.finished();
        assert.equal(proposal.status, "proposed");
        t.agent.instructions = "Edited by hand meanwhile.";
        await assert.rejects(t.service.decide("owner", proposal.id, "approve"), /changed after this proposal/);
        assert.deepEqual(await t.service.decide("owner", proposal.id, "reject"), { status: "rejected" });
    });

    it("leaves an agent that passes everything alone, and runs nightly only with auto-improve on", async () => {
        const { service, db } = setup();
        await service.addCase("owner", "a1", { input: "Hours?", expectation: "Says the opening hours" });
        await service.tick();
        assert.equal(db.improvements.length, 0, "auto-improve is off");
        await service.setAutoImprove("owner", "a1", true);
        await service.tick();
        assert.equal(db.improvements[0].status, "no_change");
    });
});
