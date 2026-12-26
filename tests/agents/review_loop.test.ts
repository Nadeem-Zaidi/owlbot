// Review loop (evaluator–optimizer): a writer drafts, a reviewer answers
// PASS or REVISE, the writer revises, up to max_rounds.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { validateFlow } from "../../src/core/flows/flow_validate";
import { FlowRunner } from "../../src/core/flows/flow_runner";
import { parseReviewVerdict } from "../../src/core/flows/flow_rules";

const P = { x: 0, y: 0 };
const start = { id: "start", type: "start", position: P };
const end = (id = "end", output = "{{previous}}") => ({ id, type: "end", position: P, output });
const edge = (from: string, to: string, branch?: string) => ({ from, to, ...(branch ? { branch } : {}) });
const review = (p: any = {}) => ({
    id: "r", type: "review", position: P,
    writer: { agent_id: "Writer", instruction: "Write a slogan about {{input}}" },
    reviewer: { agent_id: "Critic", criteria: "Must mention the price" },
    max_rounds: 3, ...p,
});
const AGENTS = new Set(["Writer", "Critic", "Broken"]);
const exists = async (_k: string, id: string) => AGENTS.has(id);

// The reviewer answers from `verdicts` in order (the last one repeats).
function setup(verdicts: string[]) {
    const prompts: { agent: string; prompt: string }[] = [];
    let drafts = 0, reviews = 0;
    const out: { ended: any } = { ended: null };
    const runner = new FlowRunner({
        repo: {
            getRunStatus: async () => "running",
            saveFlowRun: async () => {},
            pauseRun: async () => {},
            endRun: async (_id: number, status: string, trace: any, output: any, error: any) => { out.ended = { status, trace, output, error }; },
        } as any,
        agentRepo: { getAgent: async (id: string) => (AGENTS.has(id) ? { id, name: id, icon: "🤖" } : null) } as any,
        messageService: { createSession: async () => ({ id: "s" }) } as any,
        agents: {
            runOnce: async (a: any, _u: string, _s: string, prompt: string) => {
                prompts.push({ agent: a.name, prompt });
                if (a.name === "Broken") return { text: "", error: "boom" };
                if (a.name === "Writer") return { text: `draft ${++drafts}`, error: null };
                const v = verdicts[Math.min(reviews++, verdicts.length - 1)];
                return { text: v, error: null };
            },
        } as any,
    });
    const go = async (raw: any, input = "tea") => {
        const flow = await validateFlow(raw, exists);
        const result = await runner.run(1, "u", "p", "Test", flow, runner.initialState(input, flow), []);
        return { result, ...out, prompts };
    };
    return go;
}

describe("review loop validation", () => {
    it("needs a writer, a reviewer and criteria", async () => {
        const g = (r: any) => ({ nodes: [start, r, end()], edges: [edge("start", "r"), edge("r", "end", "passed")] });
        await assert.rejects(validateFlow(g(review({ writer: { agent_id: "Nobody" } })), exists), /as the writer/);
        await assert.rejects(validateFlow(g(review({ reviewer: { agent_id: "Nobody", criteria: "x" } })), exists), /as the reviewer/);
        await assert.rejects(validateFlow(g(review({ reviewer: { agent_id: "Critic", criteria: "" } })), exists), /review criteria is required/);
        await validateFlow(g(review()), exists);
    });

    it("allows 1 to 5 rounds", async () => {
        const g = (max_rounds: any) => ({ nodes: [start, review({ max_rounds }), end()], edges: [edge("start", "r"), edge("r", "end", "passed")] });
        for (const bad of [0, 6, 2.5, "x"]) await assert.rejects(validateFlow(g(bad), exists), /between 1 and 5/, String(bad));
        assert.equal((await validateFlow(g(5), exists)).nodes[1].type, "review");
    });

    it("needs the Passed outcome; Not passed is optional", async () => {
        const nodes = [start, review(), end(), end("fail")];
        await assert.rejects(validateFlow({ nodes, edges: [edge("start", "r"), edge("r", "end")] }, exists), /Passed outcome/);
        await validateFlow({ nodes, edges: [edge("start", "r"), edge("r", "end", "passed"), edge("r", "fail", "not_passed")] }, exists);
    });
});

describe("review loop runs", () => {
    it("revises until the reviewer passes it, handing back draft and feedback", async () => {
        const go = setup(["REVISE\n- mention the price", "PASS"]);
        const r = await go({ nodes: [start, review(), end("end", "{{node.r}} after {{node.r.rounds}}")], edges: [edge("start", "r"), edge("r", "end", "passed")] });
        assert.equal(r.result, "succeeded");
        assert.equal(r.ended.output, "draft 2 after 2");
        assert.deepEqual(r.prompts.map((p) => p.agent), ["Writer", "Critic", "Writer", "Critic"]);
        // Round 2's writer sees its own draft and the review.
        const second = r.prompts[2].prompt;
        assert.match(second, /Write a slogan about tea/);
        assert.match(second, /draft 1/);
        assert.match(second, /mention the price/);
        // The reviewer sees the criteria and the draft.
        assert.match(r.prompts[1].prompt, /Must mention the price/);
        assert.match(r.prompts[1].prompt, /draft 1/);
        const entry = r.ended.trace.find((t: any) => t.node_id === "r");
        assert.deepEqual(entry.rounds.map((x: any) => x.status), ["revise", "passed"]);
        assert.equal(entry.branch, "passed");
    });

    it("stops after max_rounds and takes Not passed", async () => {
        const go = setup(["REVISE\nstill no price"]);
        const r = await go({ nodes: [start, review({ max_rounds: 2 }), end(), end("fail", "gave up: {{node.r.feedback}}")],
            edges: [edge("start", "r"), edge("r", "end", "passed"), edge("r", "fail", "not_passed")] });
        assert.equal(r.result, "succeeded");
        assert.equal(r.ended.output, "gave up: still no price");
        assert.equal(r.prompts.length, 4);
    });

    it("fails the run when it doesn't pass and Not passed isn't connected", async () => {
        const go = setup(["REVISE\nno"]);
        const r = await go({ nodes: [start, review({ max_rounds: 1 }), end()], edges: [edge("start", "r"), edge("r", "end", "passed")] });
        assert.equal(r.result, "failed");
        assert.match(r.ended.error, /Didn't pass review after 1 round/);
    });

    it("an unclear verdict counts as REVISE", async () => {
        const go = setup(["Looks great to me!", "PASS"]);
        const r = await go({ nodes: [start, review(), end()], edges: [edge("start", "r"), edge("r", "end", "passed")] });
        assert.equal(r.result, "succeeded");
        assert.equal(r.ended.output, "draft 2");
        assert.match(r.prompts[2].prompt, /Looks great to me!/);
    });

    it("a failing writer fails the run", async () => {
        const go = setup(["PASS"]);
        const r = await go({ nodes: [start, review({ writer: { agent_id: "Broken", instruction: "x" } }), end()], edges: [edge("start", "r"), edge("r", "end", "passed")] });
        assert.equal(r.result, "failed");
        assert.match(r.ended.error, /Round 1: boom/);
    });
});

describe("parseReviewVerdict", () => {
    it("reads the first line only", () => {
        assert.deepEqual(parseReviewVerdict("PASS"), { pass: true, feedback: "" });
        assert.deepEqual(parseReviewVerdict("**PASS** — nice work"), { pass: true, feedback: "nice work" });
        assert.deepEqual(parseReviewVerdict("Verdict: REVISE\n- fix the title"), { pass: false, feedback: "- fix the title" });
        assert.equal(parseReviewVerdict("\n\npassed.\n").pass, true);
        assert.equal(parseReviewVerdict("REVISE").feedback, "Improve the draft.");
    });
    it("treats anything else as REVISE", () => {
        for (const a of ["", "Looks good", "I would PASS this", "Not PASS", "PASSWORD reset needed"]) {
            assert.equal(parseReviewVerdict(a).pass, false, a);
        }
    });
});
