import { randomUUID } from "node:crypto";
import * as path from "node:path";
import * as vscode from "vscode";
import { Owl, OwlError, type AgentInfo, type ModelList, type StreamEvent } from "../../typescript/src/index";
import { CodeSession, isMode, MODES, projectContext, type Answer, type Asker } from "../../typescript/src/code/session";
import { Permissions } from "../../typescript/src/code/permissions";
import { activeContext, contextLabel, contextPrompt, problemsTool, type EditorContext } from "./context";
import { Checkpoints, editorWriter, EditReview } from "./edits";
import type { ContextChip, FromView, Mode, Target, ToView, ViewState } from "./protocol";

const KEY_SECRET = "owlbot.apiKey";
const SAVED = "owlbot.session";

type Saved = { target: string; conversationId?: string };
type Pending = { resolve: (a: Answer) => void; kind: "edit" | "command"; turn: number };

// The chat view and everything behind it: one CodeSession for the workspace's
// first folder, rebuilt when the key, model/agent or trust changes.
export class ChatController implements vscode.WebviewViewProvider {
    private view?: vscode.WebviewView;
    private session: CodeSession | null = null;
    private sessionFor = "";
    private mode: Mode;
    private target = "default";
    private targets: Target[] = [{ id: "default", label: "App's default model", group: "" }];
    private running: AbortController | null = null;
    private turn = 0;
    private pending = new Map<string, Pending>();
    private attached: EditorContext[] = [];
    private useActive = true;
    private lastActive: EditorContext | null = null;
    private checkpoints = new Checkpoints();
    private status: vscode.StatusBarItem;

    constructor(
        private ctx: vscode.ExtensionContext,
        private review: EditReview,
        private log: vscode.OutputChannel,
    ) {
        this.mode = this.config<Mode>("defaultMode", "ask");
        const saved = ctx.workspaceState.get<Saved>(SAVED);
        if (saved?.target) this.target = saved.target;
        this.status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
        this.status.command = "owlbot.setMode";
        this.updateStatus();
        this.status.show();
        ctx.subscriptions.push(this.status);
    }

    // ── VS Code wiring ──────────────────────────────────────────────

    resolveWebviewView(view: vscode.WebviewView) {
        this.view = view;
        const media = vscode.Uri.joinPath(this.ctx.extensionUri, "dist");
        view.webview.options = { enableScripts: true, localResourceRoots: [media, vscode.Uri.joinPath(this.ctx.extensionUri, "media")] };
        view.webview.html = this.html(view.webview);
        view.webview.onDidReceiveMessage((m: FromView) => this.onMessage(m).catch((err) => this.post({ type: "error", message: errorText(err) })));
        view.onDidDispose(() => { this.view = undefined; });
    }

    private post(m: ToView) {
        void this.view?.webview.postMessage(m);
    }

    private config<T>(key: string, fallback: T): T {
        return vscode.workspace.getConfiguration("owlbot").get<T>(key, fallback);
    }

    private get root(): string | null {
        return vscode.workspace.workspaceFolders?.[0]?.uri.scheme === "file" ? vscode.workspace.workspaceFolders[0].uri.fsPath : null;
    }

    private async apiKey(): Promise<string | undefined> {
        return (await this.ctx.secrets.get(KEY_SECRET)) || process.env.OWLBOT_API_KEY || undefined;
    }

    private owl(key: string) {
        return new Owl({ apiKey: key, baseUrl: this.config("baseUrl", "http://localhost:3000") });
    }

    async pushState() {
        const state: ViewState = {
            hasKey: !!(await this.apiKey()),
            hasFolder: !!this.root,
            trusted: vscode.workspace.isTrusted,
            mode: this.mode,
            targets: this.targets,
            target: this.target,
            busy: !!this.running,
            baseUrl: this.config("baseUrl", "http://localhost:3000"),
        };
        this.post({ type: "state", state });
        this.pushContext();
        this.updateStatus();
    }

    // Called when the editor's selection or active file changes.
    pushContext() {
        const root = this.root;
        const active = root ? activeContext(root) : null;
        if (active) this.lastActive = active;
        else if (vscode.window.activeTextEditor) this.lastActive = null; // a non-project file is focused
        const chips: ContextChip[] = [];
        if (this.lastActive && this.useActive) chips.push({ id: "active", label: contextLabel(this.lastActive), title: this.lastActive.file, auto: true });
        for (const c of this.attached) chips.push({ id: c.id, label: contextLabel(c), title: c.file, auto: false });
        this.post({ type: "context", chips });
    }

    private updateStatus() {
        this.status.text = `$(hubot) Owl Bot · ${this.mode}`;
        this.status.tooltip = `Owl Bot Code — ${MODES[this.mode]}. Click to change.`;
        this.status.backgroundColor = this.mode === "auto" ? new vscode.ThemeColor("statusBarItem.warningBackground") : undefined;
    }

    // ── the session ─────────────────────────────────────────────────

    private async ensureSession(): Promise<CodeSession | null> {
        const root = this.root;
        const key = await this.apiKey();
        if (!root) { this.post({ type: "error", message: "Open a folder first: Owl Bot Code works on the project in it." }); return null; }
        if (!key) { this.post({ type: "error", message: "Set your Owl Bot API key first (an sk-owl-… key from Owl Bot → Developer API)." }); return null; }
        const trusted = vscode.workspace.isTrusted;
        const signature = [root, key, this.target, trusted, this.config("baseUrl", ""), this.config("maxRounds", 100), this.config("maxMinutes", 60)].join("\n");
        if (this.session && this.sessionFor === signature) return this.session;

        let permissions: Permissions;
        try { permissions = await Permissions.load(root); } catch (err) { this.post({ type: "error", message: errorText(err) }); return null; }
        const agent = this.target.startsWith("a:") ? this.target.slice(2) : undefined;
        const [model, provider] = this.target.startsWith("m:") ? splitModel(this.target.slice(2)) : [undefined, undefined];
        const session = new CodeSession({
            owl: this.owl(key),
            root,
            permissions,
            ask: this.ask,
            agent,
            model,
            provider,
            mode: this.mode,
            instructions: agent ? undefined : await projectContext(root, "inside VS Code (the user sees your edits as diffs and approves them)"),
            limits: { maxRounds: this.config("maxRounds", 100), maxMinutes: this.config("maxMinutes", 60) },
            onPlan: (steps) => this.post({ type: "plan", steps, turn: this.turn }),
            onActivity: (line) => {
                this.log.appendLine(`● ${line}`);
                if (!line.startsWith("$ ")) this.post({ type: "activity", line, turn: this.turn });
            },
            onNotice: (n) => {
                if (n.type === "mode" && n.reason === "always") {
                    this.mode = n.mode;
                    void this.pushState();
                    this.post({ type: "notice", text: "Mode: Edits — file edits won't ask again in this chat." });
                }
                if (n.type === "remembered") this.post({ type: "notice", text: `"${n.command}" now runs without asking (saved to ${path.relative(root, n.file)}).` });
            },
            writeFile: editorWriter(this.checkpoints, () => this.turn),
            // An untrusted folder: read and search only.
            edits: trusted,
            commands: trusted,
            extraTools: { problems: problemsTool(root) },
        });
        this.wrapCommands(session);
        const saved = this.ctx.workspaceState.get<Saved>(SAVED);
        if (saved?.target === this.target && saved.conversationId && !this.sessionFor) session.resume(saved.conversationId);
        this.session = session;
        this.sessionFor = signature;
        return session;
    }

    // Shows each command's output in the chat and the Output panel.
    private wrapCommands(session: CodeSession) {
        const tool = session.tools.run_command;
        if (!tool) return;
        const run = tool.run.bind(tool);
        tool.run = async (args, ctx) => {
            const result = await run(args, ctx) as { exit_code: number | null; timed_out?: true; stdout: string; stderr: string };
            const output = [result.stdout, result.stderr].filter(Boolean).join("\n").trim();
            this.log.appendLine(`$ ${args.command}\n${output}\n(exit ${result.exit_code ?? "?"}${result.timed_out ? ", timed out" : ""})\n`);
            this.post({ type: "command", command: String(args.command), exitCode: result.exit_code, output: output.slice(-6000), turn: this.turn });
            return result;
        };
    }

    // Approval questions from the tools.
    private ask: Asker = (a, signal) => new Promise<Answer>((resolve) => {
        const id = randomUUID();
        const done = (answer: Answer) => {
            if (!this.pending.has(id)) return;
            this.pending.delete(id);
            this.post({ type: "approvalDone", id, answer });
            if (a.kind === "edit") void this.review.close(id);
            resolve(answer);
        };
        this.pending.set(id, { resolve: done, kind: a.kind, turn: this.turn });
        signal?.addEventListener("abort", () => done("no"), { once: true });
        this.post({ type: "approval", id, kind: a.kind, title: a.title, detail: a.detail, canAlways: a.canAlways, turn: this.turn });
        if (a.kind === "edit" && a.file && this.root) void this.review.show(id, a.file, a.before ?? "", a.after ?? "", this.root);
        else void vscode.commands.executeCommand("owlbot.chat.focus");
    });

    answerActiveReview(answer: Answer) {
        const id = this.review.activeId() ?? [...this.pending.entries()].find(([, p]) => p.kind === "edit")?.[0];
        if (id) this.pending.get(id)?.resolve(answer);
    }

    // ── messages from the view ──────────────────────────────────────

    private async onMessage(m: FromView) {
        switch (m.type) {
            case "ready": await this.pushState(); void this.loadTargets(); return;
            case "send": this.useActive = m.useActive; await this.send(m.text); return;
            case "stop": this.running?.abort(); return;
            case "answer": this.pending.get(m.id)?.resolve(m.answer); return;
            case "openDiff": return; // the diff opens by itself; kept for older views
            case "setMode": if (isMode(m.mode)) this.setMode(m.mode); return;
            case "setTarget": await this.setTarget(m.id); return;
            case "newChat": await this.newChat(); return;
            case "setKey": await vscode.commands.executeCommand("owlbot.setApiKey"); return;
            case "detach":
                if (m.id === "active") this.useActive = false;
                else this.attached = this.attached.filter((c) => c.id !== m.id);
                this.pushContext();
                return;
            case "undo": await this.undo(m.turn); return;
            case "openFile": await this.openFile(m.path, m.line); return;
            case "openLink": await this.openLink(m.href); return;
            case "trust": await vscode.commands.executeCommand("workbench.trust.manage"); return;
            case "openFolder": await vscode.commands.executeCommand("vscode.openFolder"); return;
            case "refreshTargets": await this.loadTargets(); return;
        }
    }

    setMode(mode: Mode) {
        this.mode = mode;
        this.session?.setMode(mode);
        void this.pushState();
    }

    private async setTarget(id: string) {
        if (id === this.target) return;
        if (this.running) { this.post({ type: "notice", text: "Stop the current answer first." }); await this.pushState(); return; }
        this.target = id;
        this.session = null;
        this.sessionFor = "";
        await this.ctx.workspaceState.update(SAVED, { target: id } satisfies Saved);
        const t = this.targets.find((x) => x.id === id);
        this.post({ type: "notice", text: `${t?.group === "Agents" ? "Agent" : "Model"}: ${t?.label ?? id} — new conversation.` });
        await this.pushState();
    }

    // Models (app's and the user's own keys) and the user's Owl Bot agents.
    async loadTargets() {
        const key = await this.apiKey();
        if (!key) return;
        const owl = this.owl(key);
        const [models, agents] = await Promise.all([
            owl.models.list().catch((err) => { this.post({ type: "error", message: `Couldn't load models: ${errorText(err)}` }); return null as ModelList | null; }),
            owl.agents.list().catch(() => [] as AgentInfo[]),
        ]);
        const list: Target[] = [{ id: "default", label: "App's default model", group: "", detail: models?.default?.model ?? undefined }];
        for (const m of models?.models ?? []) list.push({ id: `m:${m.provider}|${m.model}`, label: m.model, group: m.provider_label });
        // Provider agents run at their provider and can't use local tools.
        for (const a of agents.filter((x) => x.type === "agent" && x.available)) list.push({ id: `a:${a.id}`, label: a.name, group: "Agents", detail: a.description });
        this.targets = list;
        if (!list.some((t) => t.id === this.target)) this.target = "default";
        await this.pushState();
    }

    async newChat() {
        this.running?.abort();
        this.session?.reset();
        this.checkpoints.clear();
        this.attached = [];
        this.useActive = true;
        await this.review.closeAll();
        await this.ctx.workspaceState.update(SAVED, { target: this.target } satisfies Saved);
        this.post({ type: "clear" });
        await this.pushState();
    }

    // From the editor: "Add selection to chat".
    attachSelection() {
        const root = this.root;
        const c = root ? activeContext(root) : null;
        if (!c?.text) { void vscode.window.showInformationMessage("Select some code in a file of the project first."); return; }
        this.attached.push({ ...c, id: randomUUID() });
        this.pushContext();
        void vscode.commands.executeCommand("owlbot.chat.focus");
    }

    // From the editor's menu or a quick fix: a ready-made request.
    async request(prompt: string, context: EditorContext | null) {
        await vscode.commands.executeCommand("owlbot.chat.focus");
        if (context) this.attached.push({ ...context, id: randomUUID() });
        this.useActive = false;
        this.pushContext();
        // The view may still be starting.
        for (let i = 0; i < 40 && !this.view; i++) await new Promise((r) => setTimeout(r, 50));
        this.post({ type: "prefill", text: prompt, send: true });
    }

    // ── one answer ──────────────────────────────────────────────────

    private async send(text: string) {
        if (this.running) return;
        const session = await this.ensureSession();
        if (!session) return;
        const root = session.root;
        const context = [...(this.useActive && this.lastActive ? [this.lastActive] : []), ...this.attached];
        this.attached = [];
        this.useActive = true;
        this.turn = Date.now();
        const turn = this.turn;
        this.post({ type: "user", text, chips: context.map(contextLabel), turn });
        this.pushContext();

        this.running = new AbortController();
        const signal = this.running.signal;
        await this.pushState();
        let model = "";
        let tokens: number | null = null;
        try {
            for await (const e of session.send(contextPrompt(context) + text, signal)) this.onEvent(e, turn, (r) => { model = r.model; tokens = r.usage?.total_tokens ?? null; });
            await this.ctx.workspaceState.update(SAVED, { target: this.target, conversationId: session.conversationId } satisfies Saved);
        } catch (err) {
            if (!signal.aborted) this.post({ type: "error", message: errorText(err), turn });
        } finally {
            this.running = null;
            for (const [, p] of this.pending) p.resolve("no");
            const files = this.checkpoints.files(turn).map((f) => path.relative(root, f).split(path.sep).join("/"));
            this.post({ type: "done", turn, model, tokens, files, ...(signal.aborted ? { stopped: true } : {}) });
            await this.pushState();
        }
    }

    private onEvent(e: StreamEvent, turn: number, done: (r: { model: string; usage: { total_tokens?: number } | null }) => void) {
        if (e.type === "text") this.post({ type: "text", delta: e.delta, turn });
        else if (e.type === "tool" && e.status === "started" && e.name && !(e.name in (this.session?.tools ?? {}))) this.post({ type: "activity", line: e.name.replace(/_/g, " "), turn });
        else if (e.type === "file") this.post({ type: "activity", line: `Made a file: ${e.file.filename}`, turn });
        else if (e.type === "done") done(e.result);
    }

    private async undo(turn: number) {
        const files = this.checkpoints.files(turn);
        if (!files.length) { this.post({ type: "notice", text: "Nothing to undo for that answer (or VS Code was restarted since)." }); return; }
        const root = this.root ?? "";
        const pick = await vscode.window.showWarningMessage(
            `Undo Owl Bot's changes to ${files.length} file${files.length === 1 ? "" : "s"}?`,
            { modal: true, detail: files.map((f) => path.relative(root, f)).join("\n") },
            "Undo changes",
        );
        if (pick !== "Undo changes") return;
        try {
            const count = await this.checkpoints.undo(turn);
            this.post({ type: "undone", turn, count });
        } catch (err) {
            this.post({ type: "error", message: `Couldn't undo: ${errorText(err)}` });
        }
    }

    private async openFile(rel: string, line?: number) {
        const root = this.root;
        if (!root) return;
        const abs = path.resolve(root, rel);
        if (path.relative(root, abs).startsWith("..")) return;
        try {
            const doc = await vscode.workspace.openTextDocument(abs);
            const pos = new vscode.Position(Math.max(0, (line ?? 1) - 1), 0);
            await vscode.window.showTextDocument(doc, { selection: new vscode.Range(pos, pos), preview: true });
        } catch {
            this.post({ type: "notice", text: `Couldn't open ${rel}.` });
        }
    }

    // Links in answers: web links in the browser, "src/a.ts:12" in the editor.
    private async openLink(href: string) {
        if (/^https?:\/\//i.test(href)) { await vscode.env.openExternal(vscode.Uri.parse(href)); return; }
        const m = href.replace(/^file:\/\//, "").match(/^(.*?)(?:[:#]L?(\d+))?$/);
        if (m) await this.openFile(decodeURIComponent(m[1]), m[2] ? Number(m[2]) : undefined);
    }

    // ── page ────────────────────────────────────────────────────────

    private html(webview: vscode.Webview): string {
        const nonce = randomUUID().replace(/-/g, "");
        const script = webview.asWebviewUri(vscode.Uri.joinPath(this.ctx.extensionUri, "dist", "webview.js"));
        const style = webview.asWebviewUri(vscode.Uri.joinPath(this.ctx.extensionUri, "media", "webview.css"));
        return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${webview.cspSource} https: data:; style-src ${webview.cspSource}; script-src 'nonce-${nonce}'; font-src ${webview.cspSource};">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${style}">
<title>Owl Bot Code</title>
</head>
<body>
<div id="app"></div>
<script nonce="${nonce}" src="${script}"></script>
</body>
</html>`;
    }
}

function splitModel(s: string): [string, string] {
    const i = s.indexOf("|");
    return [s.slice(i + 1), s.slice(0, i)];
}

export function errorText(err: unknown): string {
    if (err instanceof OwlError) return err.status === 401 ? `${err.message} — check your API key (Owl Bot: Set API Key).` : err.message;
    const msg = String((err as Error)?.message ?? err);
    if (/fetch failed|ECONNREFUSED|ENOTFOUND/i.test(msg)) return `Can't reach the Owl Bot server (${msg}). Check the owlbot.baseUrl setting.`;
    return msg;
}
