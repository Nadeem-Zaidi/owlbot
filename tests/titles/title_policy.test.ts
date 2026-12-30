// Chat titles: the model's answer is cleaned into a title, answers that
// aren't titles are rejected, and a chat always gets a name (from the user's
// own words) when the model gives none. The cases are real bad titles that
// were saved before this fix.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { cleanTitle, fallbackTitle, finalTitle, titleTranscript, userTextOf, TITLE_MAX_TOKENS } from "../../src/llms/title_policy";

describe("chat titles", () => {
    it("cleans markdown, labels and quotes off a title", () => {
        assert.equal(cleanTitle("### Title\nUnderstanding header.go: HTTP Header Management in Go"), "Understanding header.go: HTTP Header Management in Go");
        assert.equal(cleanTitle("Title: Node.js Redis Connection Using ioredis."), "Node.js Redis Connection Using ioredis");
        assert.equal(cleanTitle('"Connect to Redis Using ioredis"'), "Connect to Redis Using ioredis");
        assert.equal(cleanTitle("**Redis Lanes Explained**"), "Redis Lanes Explained");
        assert.equal(cleanTitle("<think>the user asks about redis</think>Redis Lanes Explained"), "Redis Lanes Explained");
    });

    it("rejects answers that aren't titles", () => {
        assert.equal(cleanTitle(""), null);
        assert.equal(cleanTitle(null), null);
        assert.equal(cleanTitle("There are three folders in the project directory:\n\n1. `http_server/`"), null);
        assert.equal(cleanTitle("Please confirm if you'd like me to proceed with the steps outlined for creating the Node.js project for Conway"), null);
    });

    it("keeps titles within 60 characters, cut at a word", () => {
        const t = cleanTitle("Understanding Distributed Session Lanes With Redis Queues Today");
        assert.ok(t && t.length <= 60);
        assert.ok(!t!.endsWith(" "));
    });

    it("falls back to the user's own words when the model gives no title", () => {
        assert.equal(finalTitle("", "can you explain lockRedis in session_lanes.ts"), "Can you explain lockRedis in session_lanes.ts");
        assert.equal(finalTitle(null, "currently the chat  title is not getting generated in side panel it always remains"), "Currently the chat title is not getting generated…");
        assert.equal(fallbackTitle(""), "New Conversation");
        assert.equal(finalTitle("Chat Title Generation Fix", "anything"), "Chat Title Generation Fix");
    });

    it("sends the title model a short transcript, not the whole chat", () => {
        const t = titleTranscript("x".repeat(5000), "y".repeat(5000));
        assert.ok(t.length < 2700, `transcript was ${t.length} chars`);
        assert.ok(t.startsWith("User: ") && t.includes("\n\nAssistant: "));
    });

    it("reads the user's text without hidden instructions", () => {
        const text = userTextOf([{ type: "message", role: "user", content: [
            { type: "text", text: "Summarize my notes" },
            { type: "text", text: "Search the knowledge base first.", hidden: true },
        ] } as any]);
        assert.equal(text, "Summarize my notes");
    });

    it("leaves reasoning models room to think before the title", () => {
        // 40 tokens left DeepSeek v4 with an empty answer (finish "length").
        assert.ok(TITLE_MAX_TOKENS >= 1024);
    });
});
