# gluon-sdk

Call your Gluon models and agents from any JavaScript or TypeScript code: Node 18+, Deno, Bun, edge functions and browsers.

Calls run as the owner of the API key, just like their chats in the Gluon app:

- Their **App / My key** setting decides which models are available and who pays.
- Their plan's limits apply.
- Agents run the same way they do in chat, with their tools, documents and files.

## Install

```bash
npm install gluon-sdk
```

Until the package is published, install it from this folder: run `npm install ../path/to/gluon/sdk/typescript`, or run `npm pack` here and install the `.tgz` file it creates.

## Get an API key

In Gluon, open the account menu, then **Developer API**, then **Create key**. You get a key that starts with `sk-gluon-`.

Keep it secret. Anyone with the key can use your models and agents as you. Store it in an environment variable, not in your code.

## Quick start

The quickest way is to pass the key and your server on each call:

```ts
import gluon from "gluon-sdk";

const reply = await gluon.call({
  apiKey: process.env.GLUON_API_KEY,
  baseUrl: "https://your-gluon-server",   // or set GLUON_BASE_URL
  model: "claude-opus-5-5",                // optional: your default model
  input: "Write a haiku about gluons",
});
console.log(reply.text);
```

Or create a client once and reuse it:

```ts
import { Gluon } from "gluon-sdk";

const gluon = new Gluon({ apiKey: process.env.GLUON_API_KEY, baseUrl: "https://your-gluon-server" });
```

If `GLUON_API_KEY` and `GLUON_BASE_URL` are set in the environment, `new Gluon()` and the default `gluon` export pick them up. With no base URL set, the SDK uses `http://localhost:3000`.

## Models

```ts
const { default: def, models } = await gluon.models.list();
// models: [{ model: "gpt-5.1", provider: "openai", provider_label: "ChatGPT", source: "app" },
//          { model: "deepseek-flash", provider: "key:…", provider_label: "My DeepSeek · your key", source: "own_key" }]

await gluon.call({ input: "Hi" });                              // your default model
await gluon.call({ model: "gpt-5.1", input: "Hi" });            // any model from the list
await gluon.call({ model: "shared-model", provider: "key:…", input: "Hi" }); // when two sources have the same model
await gluon.call({ input: "Hi", instructions: "Answer in French." });       // a system prompt
```

## Conversations

Each result has a `conversationId`. Pass it back to continue the same conversation:

```ts
const first = await gluon.call({ input: "My name is Sam." });
const second = await gluon.call({ input: "What's my name?", conversationId: first.conversationId });
```

Or let the SDK keep track of the ID for you:

```ts
const chat = gluon.conversation({ model: "gpt-5.1" });
await chat.send("My name is Sam.");
const r = await chat.send("What's my name?");
```

SDK conversations are stored on the server. They don't appear in the app's chat list.

## Streaming

```ts
for await (const event of gluon.stream({ input: "Explain RAG in 3 bullet points" })) {
  if (event.type === "text") process.stdout.write(event.delta);
  if (event.type === "done") console.log("\n", event.result.usage);
}
```

The stream sends these events:

| Event | Contents |
|---|---|
| `start` | `{ conversationId }` |
| `text` | `{ delta }` |
| `tool` | `{ id, name, status: "started" \| "done" }` |
| `file` | `{ file }` |
| `done` | `{ result }` |

If the run fails, the loop throws an `GluonError`.

## Agents

Two kinds of agent are supported:

- **Agents** you built in Gluon's agent editor.
- **Provider agents**, which run on Claude, ChatGPT or DeepSeek.

```ts
const agents = await gluon.agents.list();
// [{ id, type: "agent" | "provider_agent", name, model, provider, available }]

const result = await gluon.agents.run({ agent: "AGENT_ID", input: "Find 5 budget laptops and put them in Excel" });
console.log(result.text);

// Files the agent made: Word, Excel, or anything a provider agent saved in its sandbox.
import { writeFileSync } from "node:fs";
for (const f of result.files) {
  const { filename, data } = await gluon.files.download(f.id);
  writeFileSync(filename, data);
}

// Streaming, and multi-turn conversations, work the same way as for models.
for await (const e of gluon.agents.stream({ agent: "AGENT_ID", input: "Go" })) { /* … */ }
const support = gluon.agents.conversation({ agent: "AGENT_ID" });
await support.send("Hi");
```

To find an agent's ID, use `gluon.agents.list()`. The Developer API page in the app also lists them.

A provider agent can't run while its provider is switched off on the Provider agents page. In that case it shows `available: false`.

## Images

Instead of a string, `input` can be a list of parts:

```ts
await gluon.call({
  input: [
    { type: "text", text: "What's in this picture?" },
    { type: "image", data: base64Png, media_type: "image/png" },
    { type: "image_url", url: "https://example.com/photo.jpg" },
  ],
});
```

## Your own tools

You can give the model or an agent tools that run on your machine. The model decides when to call them. The SDK runs your function, sends the result back to the model, and the answer continues.

```ts
import { readFile } from "node:fs/promises";

const r = await gluon.call({
  input: "Summarize package.json",
  tools: {
    read_file: {
      description: "Reads a file from the project",
      parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
      parallel: true,                       // safe to run alongside other parallel tools
      run: ({ path }) => readFile(path, "utf8"),
    },
  },
});
```

- Whatever `run` returns goes to the model. That can be text or anything JSON.
- If `run` throws, the model is told the call failed and why.
- Calls with tools always stream underneath. With `gluon.stream`, you also get a `tool_call` event for each call.
- `gluon.agents.run` and `gluon.agents.stream` accept `tools` too. Your tools are added to the agent's own tools.
- Provider agents can't use your tools, because their tools run at the provider.
- Your tools run in your process with your permissions. Validate the arguments the model sends you, just as you would validate user input.

## gluon-code: a coding agent in your terminal

`gluon-code` comes with this package. It's a coding agent that works on the project folder you start it in. It can:
- read and search the code;
- edit files;
- run commands such as tests, builds, git and docker, with their output shown as they run;
- start things that keep running (a dev server, `docker compose up`, a watcher) in the background, check their output, type into them and stop them.

It asks you before every edit and every command, and shows you the diff or the exact command line first. It uses the Gluon models you can use, or one of your Gluon agents.

```bash
cd my-project
export GLUON_API_KEY=sk-gluon-…            # Gluon → Developer API
export GLUON_BASE_URL=https://your-gluon-server
npx gluon-code                          # chat
npx gluon-code -m claude-opus-5-5       # a specific model (/models lists them)
npx gluon-code -a <agent-id>            # one of your agents
npx gluon-code -p "why does npm test fail?"   # one question, then exit
```

| Option | What it does |
|---|---|
| `--auto-edit` | Edits files without asking. Commands still ask. |
| `--yes` | Never asks. Use it only in a throwaway folder or a container. |
| `--cwd <folder>` | Works on another folder. |
| `--shell <name>` | The shell for commands: `default` (cmd.exe on Windows, sh elsewhere), `cmd`, `powershell` or `bash` (Git Bash on Windows). `GLUON_SHELL` sets it too. |

Without a terminal to ask in (for example in CI), edits and commands are refused unless you pass `--auto-edit` or `--yes`.

Commands you can type in the chat:

| Command | What it does |
|---|---|
| `/new` | Starts a fresh conversation. |
| `/model <id>` | Switches to another model. |
| `/models` | Lists the models you can use. |
| `/ps` | Lists the background processes it started. |
| `/stop <id>` | Stops one of them, e.g. `/stop p1`. |
| `/help` | Shows help. |
| `/exit` | Quits. |

Ctrl+C stops the current answer, including a running command. Pressing it again quits.

**Commands and background processes:**
- A command's output shows (dimmed) while it runs.
- Commands get no input, so one that asks a question fails at once instead of hanging. They stop after 5 minutes unless the agent asks for longer (up to 30).
- Servers, watchers and `docker compose up` run as background processes (`p1`, `p2`, …). The agent can:
  - wait for a line such as "listening on";
  - call the app and read its logs;
  - type into it;
  - stop it.
- Starting one asks first, like any command, and deny rules apply.
- At most 6 run at a time. They all stop when gluon-code quits.

**Long tasks:** one answer may use up to 100 rounds of tool calls and 60 minutes. Change that with `--max-rounds` (up to 200) and `--max-minutes` (up to 180). When the limit is reached, it stops with a summary of where it got to; type "continue" to go on. Your plan's limits still apply.

**Plan:** for tasks with several steps, it keeps a checklist and updates it as it works:
```
  ✓ Find where greet is defined
  ▸ Change the message
  ○ Run the tests
```

**Permissions:** settings files decide which commands run without asking. There are two: `.gluon/settings.json` in the project, and `~/.gluon/settings.json` for all your projects.

```json
{
  "allow": ["npm test", "npm run *", "npx tsc --noEmit"],
  "deny": ["git push*", "rm *"],
  "autoEdit": false
}
```

- `allow`: commands that run without asking. `*` matches anything. A rule only covers a simple command, so anything chained, piped or redirected (`&&`, `;`, `|`, `>`, `` ` ``, `$()`) is still asked about. `git status`, `git diff` and `pwd` are always allowed.
- `deny`: commands that never run, even with `--yes`. Each part of a chained command is checked.
- `autoEdit`: `true` edits files without asking.
- When it asks about a command, answer `a` to save that exact command to the project's `allow` list.
- `/permissions` shows the rules in force.

Allow rules also work without a terminal, for example in CI. Commands that match one run there; everything else is refused unless you pass `--yes`.

You can set the same budget from code with `limits`:

```ts
await gluon.call({ input, tools, limits: { maxRounds: 100, maxMinutes: 60 } });
```

**What it can touch:** only paths inside the project folder. A path that leads outside, even through a symlink, is refused. `.git`, `node_modules` and build output are skipped when it lists and searches.

**Project instructions:** if the folder has an `GLUON.md` or `AGENTS.md`, its contents are added to the instructions. Use it for things like how to run the tests or the code style.

**History:** each session is an SDK conversation, so it shows up under SDK history.

## History

Every SDK conversation is saved. SDK conversations don't appear in your chat list. You can list them, read them, download them or delete them. You can do the same on the Developer API page, under "SDK history".

```ts
// A page at a time, newest first. Pass next_cursor back to get the next page.
const page = await gluon.conversations.list({ limit: 20 });

// Or loop over everything. Filters are optional.
for await (const c of gluon.conversations.listAll({ agent: "agent-id", since: "2026-12-01" })) {
  console.log(c.id, c.title, c.updated_at);
}

// One conversation with its messages. tools: true adds each tool step.
const convo = await gluon.conversations.get(page.conversations[0].id);
for (const m of convo.messages) console.log(m.role, m.text, m.files ?? []);

// Export as a file's text.
//   json  = everything in one document
//   jsonl = one conversation per line
//   csv   = one message per row
//   md    = readable Markdown
const { filename, text } = await gluon.conversations.export({ format: "jsonl" });
await import("node:fs/promises").then((fs) => fs.writeFile(filename, text));

// One conversation as Markdown or JSON.
await gluon.conversations.export({ id: convo.id, format: "md" });

await gluon.conversations.delete(convo.id);
```

You can combine these filters:
- `agent`: an agent's ID;
- `keyId`: the ID of the API key that started the conversation, as shown on the Developer API page (not the key itself);
- `since` / `until`: a date or a `Date`.

One export covers at most 2,000 conversations, newest first. Use `since` and `until` to export older ones.

## Errors

Failures throw an `GluonError` with three fields: `status`, `code` and a readable `message`.

```ts
import { GluonError } from "gluon-sdk";

try {
  await gluon.call({ model: "nope", input: "Hi" });
} catch (e) {
  if (e instanceof GluonError) console.error(e.status, e.code, e.message);
}
```

| Code | Meaning |
|---|---|
| `invalid_api_key` (401) | The key is wrong or missing. |
| `key_disabled` (403) | The key is turned off. |
| `model_not_found` (404) | The model isn't available to you. |
| `agent_not_found` (404) | No agent with that ID. |
| `conversation_not_found` (404) | No conversation with that ID. |
| `agent_unavailable` (409) | The provider agent is switched off. |
| `run_failed` (502) | The model or agent failed. The message says why, for example plan limits. |
| `timeout` (408) | No answer in time. The default is 10 minutes; change it with `timeout`. |
| `network_error` | The server couldn't be reached. |

The server limits how often you can call it, the same way it limits chat messages. You can set the limit with `CHAT_RATE_LIMIT_PER_MINUTE` on the server.

## Options

Every method also accepts these options, which override the client's settings for that call:

- `apiKey`
- `baseUrl`
- `timeout` (milliseconds)
- `signal` (an `AbortSignal`, to cancel the call)

## Browsers

From a web page, the browser blocks the request unless your server allows the page's origin. Add the origin to `CORS_ORIGINS` on the Gluon server.

Never ship an API key in public front-end code. Make the call from your own backend instead.
