import { randomUUID } from "node:crypto";
import * as path from "node:path";
import * as vscode from "vscode";
import { Gluon, GluonError, type AgentInfo, type Input, type ModelList, type StreamEvent, type Usage } from "../../typescript/src/index";
import { CodeSession, isMode, MODES, projectContext, type Answer, type Asker } from "../../typescript/src/code/session";
import { Permissions } from "../../typescript/src/code/permissions";
import { BackgroundProcesses, isShell, type ProcessInfo, type ShellName } from "../../typescript/src/code/processes";
import { ProcessTerminals } from "./terminals";
import { activeContext, contextLabel, contextPrompt, fileContext, problemsTool, stripContext, terminalContext, type EditorContext } from "./context";
import { Checkpoints, editorWriter, EditReview } from "./edits";
import type { ChatSummary, ContextChip, FromView, ImageAttachment, LoadedMessage, Mode, Target, ToView, ViewState } from "./protocol";

export const KEY_SECRET = "gluon.apiKey";
const SAVED = "gluon.session";
const CHATS = "gluon.chats";
const FOLDER = "gluon.folder";
const MAX_CHATS = 50;

type Saved = { target: string; conversationId?: string };
type Pending = { resolve: (a: Answer) => void; kind: "edit" | "command"; turn: number };
type Sent = { text: string; context: EditorContext[]; images: ImageAttachment[] };

// The chat view and everything behind it: one CodeSession for the project
// folder, rebuilt when the key, model/agent, folder or trust changes.
export class ChatController implements vscode.WebviewViewProvider {
    private view?: vscode.WebviewView;
    private session: CodeSession | null = null;
    private sessionFor = "";
    // A conversation to continue when the next session is made (restart, History).
    private resumeId: string | null = null;
    private mode: Mode;
    private target = "default";
    private targets: Target[] = [{ id: "default", label: "App's default model", group: "" }];
    private running: AbortController | null = null;
    private turn = 0;
    private pending = new Map<string, Pending>();
    private attached: EditorContext[] = [];
    private useActive = true;
    private lastActive: EditorContext | null = null;
    private lastSent: Sent | null = null;
    private checkpoints = new Checkpoints();
    private status: vscode.StatusBarItem;
    // Background processes, shared by the chats (a new chat keeps the dev server).
    private terminals = new ProcessTerminals();
    readonly processes = new BackgroundProcesses({
        onStart: (p) => { this.terminals.started(p); this.pushProcesses(); },
        onOutput: (id, chunk) => this.terminals.output(id, chunk),
        onExit: (p) => { this.terminals.exited(p); this.pushProcesses(); this.onProcessExit(p); },
    });
    // Command output on its way to the view, sent a few times a second.
    private outBuf = new Map<string, string>();
    private outTimer: ReturnType<typeof setTimeout> | undefined;

    constructor(
        private ctx: vscode.ExtensionContext,
        private review: EditReview,
        private log: vscode.OutputChannel,
    ) {
        this.mode = this.config<Mode>("defaultMode", "ask");
        const saved = ctx.workspaceState.get<Saved>(SAVED);
        if (saved?.target) this.target = saved.target;
        if (saved?.conversationId) this.resumeId = saved.conversationId;
        this.status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
        this.status.command = "gluon.setMode";
        this.updateStatus();
        this.status.show();
        this.terminals.attach(this.processes);
        ctx.subscriptions.push(this.status, { dispose: () => this.dispose() });
    }

    // VS Code closing or the extension stopping: nothing keeps running.
    dispose() {
        this.running?.abort();
        this.processes.stopAll(true);
        this.terminals.dispose();
    }

    // ── VS Code wiring ──────────────────────────────────────────────

    resolveWebviewView(view: vscode.WebviewView) {
        this.view = view;
        const media = vscode.Uri.joinPath(this.ctx.extensionUri, "dist");
        view.webview.options = { enableScripts: true, localResourceRoots: [media, vscode.Uri.joinPath(this.ctx.extensionUri, "media")] };
        view.webview.html = this.html(view.webview);
        view.webview.onDidReceiveMessage((m: FromView) => this.onMessage(m).catch((err) => this.postError(err)));
        view.onDidDispose(() => { this.view = undefined; });
    }

    private post(m: ToView) {
        void this.view?.webview.postMessage(m);
    }

    private postError(err: unknown, turn?: number) {
        const quota = err instanceof GluonError && (err.code === "quota_exceeded" || err.status === 402);
        const badKey = err instanceof GluonError && err.status === 401;
        this.post({ type: "error", message: errorText(err), turn, ...(quota ? { action: "billing" as const } : badKey ? { action: "setKey" as const } : {}) });
    }

    private config<T>(key: string, fallback: T): T {
        return vscode.workspace.getConfiguration("gluon").get<T>(key, fallback);
    }

    private get baseUrl(): string {
        return this.config("baseUrl", "http://localhost:3000");
    }

    // The project folder: the one picked (Choose Project Folder), else the first.
    get root(): string | null {
        const folders = (vscode.workspace.workspaceFolders ?? []).filter((f) => f.uri.scheme === "file");
        const picked = this.ctx.workspaceState.get<string>(FOLDER);
        return (folders.find((f) => f.uri.toString() === picked) ?? folders[0])?.uri.fsPath ?? null;
    }

    async apiKey(): Promise<string | undefined> {
        return (await this.ctx.secrets.get(KEY_SECRET)) || process.env.GLUON_API_KEY || undefined;
    }

    gluon(key: string) {
        return new Gluon({ apiKey: key, baseUrl: this.baseUrl });
    }

    // The model picked, for one-off calls (e.g. commit messages); agents: the default model.
    get modelChoice(): { model?: string; provider?: string } {
        if (!this.target.startsWith("m:")) return {};
        const [model, provider] = splitModel(this.target.slice(2));
        return { model, provider };
    }

    async pushState() {
        const root = this.root;
        const state: ViewState = {
            hasKey: !!(await this.apiKey()),
            hasFolder: !!root,
            folder: root ? path.basename(root) : "",
            folders: (vscode.workspace.workspaceFolders ?? []).length,
            trusted: vscode.workspace.isTrusted,
            mode: this.mode,
            targets: this.targets,
            target: this.target,
            busy: !!this.running,
            baseUrl: this.baseUrl,
        };
        this.post({ type: "state", state });
        this.pushContext();
        this.pushProcesses();
        this.updateStatus();
    }

    private pushProcesses() {
        // The running ones, and ones that ended in the last minute.
        const recent = Date.now() - 60_000;
        const list = this.processes.list().filter((p) => p.running || p.startedAt > recent || this.endedAt.get(p.id)! > recent)
            .map(({ id, name, command, running, exitCode }) => ({ id, name, command, running, exitCode }));
        this.post({ type: "processes", list });
        this.updateStatus();
    }

    private endedAt = new Map<string, number>();
    private onProcessExit(p: ProcessInfo) {
        this.endedAt.set(p.id, Date.now());
        setTimeout(() => this.pushProcesses(), 61_000);
    }

    private get shell(): ShellName {
        const s = this.config<string>("shell", "default");
        return isShell(s) ? s : "default";
    }

    // Command output, batched so a chatty build doesn't flood the view.
    private queueOutput(id: string, chunk: string) {
        this.log.append(chunk);
        this.outBuf.set(id, (this.outBuf.get(id) ?? "") + chunk);
        this.outTimer ??= setTimeout(() => this.flushOutput(), 120);
    }

    private flushOutput() {
        this.outTimer = undefined;
        for (const [id, chunk] of this.outBuf) this.post({ type: "commandOutput", id, chunk: chunk.slice(-8000) });
        this.outBuf.clear();
    }

    // Called when the editor's selection or active file changes.
    pushContext() {
        const root = this.root;
        const active = root ? activeContext(root) : null;
        if (active) this.lastActive = active;
        else if (vscode.window.activeTextEditor) this.lastActive = null; // a non-project file is focused
        const chips: ContextChip[] = [];
        if (this.lastActive && this.useActive) chips.push({ id: "active", label: contextLabel(this.lastActive), title: this.lastActive.file, auto: true });
        for (const c of this.attached) chips.push({ id: c.id, label: contextLabel(c), title: c.kind === "terminal" ? "Copied from the terminal" : c.file, auto: false });
        this.post({ type: "context", chips });
    }

    private updateStatus() {
        const bg = this.processes.running().length;
        this.status.text = `${this.running ? "$(sync~spin)" : "$(hubot)"} Gluon · ${this.mode}${bg ? ` · $(server-process) ${bg}` : ""}`;
        this.status.tooltip = `Gluon Code — ${MODES[this.mode]}.${this.running ? " Working on an answer." : ""}${bg ? ` ${bg} background process${bg === 1 ? "" : "es"} running.` : ""} Click to change the mode.`;
        this.status.backgroundColor = this.mode === "auto" ? new vscode.ThemeColor("statusBarItem.warningBackground") : undefined;
    }

    // ── the session ─────────────────────────────────────────────────

    private async ensureSession(): Promise<CodeSession | null> {
        const root = this.root;
        const key = await this.apiKey();
        if (!root) { this.post({ type: "error", message: "Open a folder first: Gluon Code works on the project in it." }); return null; }
        if (!key) { this.post({ type: "error", message: "Set your Gluon API key first (an sk-gluon-… key from Gluon → Developer API).", action: "setKey" }); return null; }
        const trusted = vscode.workspace.isTrusted;
        const signature = [root, key, this.target, trusted, this.baseUrl, this.config("maxRounds", 100), this.config("maxMinutes", 60), this.shell].join("\n");
        if (this.session && this.sessionFor === signature) return this.session;

        let permissions: Permissions;
        try { permissions = await Permissions.load(root); } catch (err) { this.postError(err); return null; }
        const agent = this.target.startsWith("a:") ? this.target.slice(2) : undefined;
        const { model, provider } = this.modelChoice;
        const session = new CodeSession({
            gluon: this.gluon(key),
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
            shell: this.shell,
            processes: this.processes,
            // Each command's output, live in the chat and the Output panel.
            commandEvents: {
                start: (id, command) => {
                    this.log.appendLine(`$ ${command}`);
                    this.post({ type: "commandStart", id, command, turn: this.turn });
                },
                output: (id, chunk) => this.queueOutput(id, chunk),
                end: (id, result) => {
                    this.flushOutput();
                    const output = [result.stdout, result.stderr].filter(Boolean).join("\n").trim();
                    this.log.appendLine(`\n(exit ${result.exit_code ?? "?"}${result.timed_out ? ", timed out" : ""})\n`);
                    this.post({ type: "command", id, command: "", exitCode: result.exit_code, output: output.slice(-6000), turn: this.turn, ...(result.timed_out ? { timedOut: true } : {}) });
                },
            },
        });
        if (this.resumeId) session.resume(this.resumeId);
        this.resumeId = null;
        this.session = session;
        this.sessionFor = signature;
        return session;
    }

    // A different model, agent or folder: the next message starts a new conversation.
    private dropSession() {
        this.session = null;
        this.sessionFor = "";
        this.resumeId = null;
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
        else void vscode.commands.executeCommand("gluon.chat.focus");
    });

    answerActiveReview(answer: Answer) {
        const id = this.review.activeId() ?? [...this.pending.entries()].find(([, p]) => p.kind === "edit")?.[0];
        if (id) this.pending.get(id)?.resolve(answer);
    }

    // ── messages from the view ──────────────────────────────────────

    private async onMessage(m: FromView) {
        switch (m.type) {
            case "ready": await this.pushState(); void this.loadTargets(); return;
            case "send": this.useActive = m.useActive; await this.send(m.text, m.images ?? []); return;
            case "stop": this.stop(); return;
            case "retry": await this.retry(); return;
            case "answer": this.pending.get(m.id)?.resolve(m.answer); return;
            case "setMode": if (isMode(m.mode)) this.setMode(m.mode); return;
            case "setTarget": await this.setTarget(m.id); return;
            case "newChat": await this.newChat(); return;
            case "setKey": await vscode.commands.executeCommand("gluon.setApiKey"); return;
            case "detach":
                if (m.id === "active") this.useActive = false;
                else this.attached = this.attached.filter((c) => c.id !== m.id);
                this.pushContext();
                return;
            case "attach": await this.attachMenu(); return;
            case "pickFile": await this.pickFiles(); return;
            case "undo": await this.undo(m.turn); return;
            case "reviewFile": await this.reviewFile(m.turn, m.path); return;
            case "openFile": await this.openFile(m.path, m.line); return;
            case "openLink": await this.openLink(m.href); return;
            case "insert": await this.insert(m.code); return;
            case "history": await this.showHistory(); return;
            case "openChat": await this.openChat(m.id); return;
            case "deleteChat": await this.deleteChat(m.id); return;
            case "export": await this.exportChat(); return;
            case "permissions": await this.openPermissions(); return;
            case "billing": await this.openBilling(); return;
            case "chooseFolder": await this.chooseFolder(); return;
            case "stopProcess": await this.processes.stop(m.id).catch(() => undefined); return;
            case "showProcess":
                if (!this.terminals.show(m.id)) this.log.show(true);
                return;
            case "trust": await vscode.commands.executeCommand("workbench.trust.manage"); return;
            case "openFolder": await vscode.commands.executeCommand("vscode.openFolder"); return;
            case "refreshTargets": await this.loadTargets(); return;
        }
    }

    stop() {
        this.running?.abort();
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
        this.dropSession();
        await this.ctx.workspaceState.update(SAVED, { target: id } satisfies Saved);
        const t = this.targets.find((x) => x.id === id);
        this.post({ type: "notice", text: `${t?.group === "Agents" ? "Agent" : "Model"}: ${t?.label ?? id} — new conversation.` });
        await this.pushState();
    }

    // Models (Auto, the app's and the user's own keys) and the user's Gluon agents.
    async loadTargets() {
        const key = await this.apiKey();
        if (!key) return;
        const gluon = this.gluon(key);
        const [models, agents] = await Promise.all([
            gluon.models.list().catch((err) => { this.postError(new GluonError(`Couldn't load models: ${errorText(err)}`, (err as GluonError)?.status ?? 0, (err as GluonError)?.code ?? "")); return null as ModelList | null; }),
            gluon.agents.list().catch(() => [] as AgentInfo[]),
        ]);
        const list: Target[] = [{ id: "default", label: "App's default model", group: "", detail: models?.default?.model ?? undefined }];
        for (const m of models?.models ?? []) {
            // Auto picks a model for each message.
            const auto = m.provider === "auto";
            list.push({ id: `m:${m.provider}|${m.model}`, label: auto ? "Auto — picks a model per message" : m.model, group: auto ? "" : m.provider_label });
        }
        // Provider agents run at their provider and can't use local tools.
        for (const a of agents.filter((x) => x.type === "agent" && x.available)) list.push({ id: `a:${a.id}`, label: a.name, group: "Agents", detail: a.description });
        this.targets = list;
        if (models && !list.some((t) => t.id === this.target)) { this.target = "default"; this.dropSession(); }
        await this.pushState();
    }

    async newChat() {
        this.running?.abort();
        this.session?.reset();
        this.resumeId = null;
        this.checkpoints.clear();
        this.attached = [];
        this.useActive = true;
        this.lastSent = null;
        await this.review.closeAll();
        await this.ctx.workspaceState.update(SAVED, { target: this.target } satisfies Saved);
        this.post({ type: "clear" });
        await this.pushState();
    }

    // ── what goes with a message ────────────────────────────────────

    private addContext(c: EditorContext) {
        this.attached.push(c);
        this.pushContext();
        void vscode.commands.executeCommand("gluon.chat.focus");
    }

    // From the editor: "Add selection to chat".
    attachSelection() {
        const root = this.root;
        const c = root ? activeContext(root) : null;
        if (!c?.text) { void vscode.window.showInformationMessage("Select some code in a file of the project first."); return; }
        this.addContext({ ...c, id: randomUUID() });
    }

    // From the Explorer or an editor tab: whole files.
    async attachFiles(uris: vscode.Uri[]) {
        const root = this.root;
        if (!root) return;
        for (const uri of uris) {
            try { this.addContext(await fileContext(root, uri, randomUUID())); } catch (err) { void vscode.window.showWarningMessage(errorText(err)); }
        }
    }

    // A quick pick of the project's files.
    async pickFiles() {
        const root = this.root;
        if (!root) return;
        const found = await vscode.workspace.findFiles(new vscode.RelativePattern(root, "**/*"), "{**/node_modules/**,**/.git/**,**/dist/**,**/out/**,**/build/**,**/.next/**,**/coverage/**}", 5000);
        const items = found
            .map((uri) => ({ uri, rel: path.relative(root, uri.fsPath).split(path.sep).join("/") }))
            .sort((a, b) => a.rel.localeCompare(b.rel))
            .map((f) => ({ label: path.basename(f.rel), description: path.dirname(f.rel) === "." ? "" : path.dirname(f.rel), uri: f.uri }));
        const picked = await vscode.window.showQuickPick(items, { title: "Add files to the chat", placeHolder: "Type to find a file", canPickMany: true, matchOnDescription: true });
        if (picked?.length) await this.attachFiles(picked.map((p) => p.uri));
    }

    // From the terminal: its selection (copied through the clipboard, which is put back).
    async attachTerminalSelection() {
        const before = await vscode.env.clipboard.readText();
        await vscode.env.clipboard.writeText("");
        await vscode.commands.executeCommand("workbench.action.terminal.copySelection");
        const text = (await vscode.env.clipboard.readText()).trim();
        await vscode.env.clipboard.writeText(before);
        if (!text) { void vscode.window.showInformationMessage("Select some text in the terminal first."); return; }
        this.addContext(terminalContext(text, randomUUID()));
    }

    // The + button.
    private async attachMenu() {
        const pick = await vscode.window.showQuickPick([
            { label: "$(file) Files…", description: "From this project", id: "files" },
            { label: "$(file-media) Image…", description: "PNG, JPEG, GIF or WebP — or paste one into the box", id: "image" },
            { label: "$(terminal) Terminal selection", description: "What's selected in the terminal", id: "terminal" },
            { label: "$(warning) Problems", description: "The errors and warnings in the open file", id: "problems" },
        ], { title: "Add to the chat" });
        if (pick?.id === "files") await this.pickFiles();
        else if (pick?.id === "image") await this.pickImage();
        else if (pick?.id === "terminal") await this.attachTerminalSelection();
        else if (pick?.id === "problems") this.attachProblems();
    }

    private async pickImage() {
        const uris = await vscode.window.showOpenDialog({ canSelectMany: true, filters: { Images: ["png", "jpg", "jpeg", "gif", "webp"] }, title: "Add images to the chat" });
        for (const uri of uris ?? []) {
            const ext = path.extname(uri.fsPath).slice(1).toLowerCase();
            const mediaType = ext === "jpg" || ext === "jpeg" ? "image/jpeg" : ext === "gif" ? "image/gif" : ext === "webp" ? "image/webp" : "image/png";
            const bytes = await vscode.workspace.fs.readFile(uri);
            if (bytes.byteLength > 5_000_000) { void vscode.window.showWarningMessage(`${path.basename(uri.fsPath)} is over 5 MB.`); continue; }
            this.post({ type: "image", image: { name: path.basename(uri.fsPath), mediaType, data: Buffer.from(bytes).toString("base64") } });
        }
    }

    private attachProblems() {
        const root = this.root;
        const editor = vscode.window.activeTextEditor;
        if (!root || !editor) { void vscode.window.showInformationMessage("Open a file of the project first."); return; }
        const diags = vscode.languages.getDiagnostics(editor.document.uri).filter((d) => d.severity <= vscode.DiagnosticSeverity.Warning);
        if (!diags.length) { void vscode.window.showInformationMessage("No errors or warnings in this file."); return; }
        const file = vscode.workspace.asRelativePath(editor.document.uri, false);
        const text = diags.slice(0, 100).map((d) => `${file}:${d.range.start.line + 1}: ${d.severity === vscode.DiagnosticSeverity.Error ? "error" : "warning"}: ${d.message.split("\n")[0]}`).join("\n");
        this.addContext({ id: randomUUID(), kind: "problems", file, language: "text", text });
        this.post({ type: "notice", text: `Added ${diags.length} problem${diags.length === 1 ? "" : "s"} from ${file}.` });
    }

    // From the editor's menu or a quick fix: a ready-made request.
    async request(prompt: string, context: EditorContext | null) {
        await vscode.commands.executeCommand("gluon.chat.focus");
        if (context) this.attached.push({ ...context, id: randomUUID() });
        this.useActive = false;
        this.pushContext();
        // The view may still be starting.
        for (let i = 0; i < 40 && !this.view; i++) await new Promise((r) => setTimeout(r, 50));
        this.post({ type: "prefill", text: prompt, send: true });
    }

    // ── one answer ──────────────────────────────────────────────────

    private async send(text: string, images: ImageAttachment[]) {
        if (this.running) return;
        const context = [...(this.useActive && this.lastActive ? [this.lastActive] : []), ...this.attached];
        this.attached = [];
        this.useActive = true;
        await this.run({ text, context, images });
    }

    // "Ask again": the last message, with what went with it.
    private async retry() {
        if (this.running) return;
        if (!this.lastSent) { this.post({ type: "notice", text: "Nothing to ask again yet." }); return; }
        await this.run(this.lastSent);
    }

    private async run(sent: Sent) {
        const session = await this.ensureSession();
        if (!session) return;
        this.lastSent = sent;
        const root = session.root;
        this.turn = Date.now();
        const turn = this.turn;
        this.post({ type: "user", text: sent.text, chips: [...sent.context.map(contextLabel), ...sent.images.map((i) => `🖼 ${i.name}`)], turn });
        this.pushContext();

        const prompt = contextPrompt(sent.context) + sent.text;
        const input: Input = sent.images.length
            ? [{ type: "text", text: prompt }, ...sent.images.map((i) => ({ type: "image" as const, data: i.data, media_type: i.mediaType }))]
            : prompt;
        this.running = new AbortController();
        const signal = this.running.signal;
        await this.pushState();
        let model = "";
        let usage: Usage | null = null;
        try {
            for await (const e of session.send(input, signal)) this.onEvent(e, turn, (r) => { model = r.model; usage = r.usage; });
            if (session.conversationId) {
                await this.ctx.workspaceState.update(SAVED, { target: this.target, conversationId: session.conversationId } satisfies Saved);
                await this.remember(session.conversationId, sent.text);
            }
        } catch (err) {
            if (!signal.aborted) this.postError(err, turn);
        } finally {
            this.running = null;
            for (const [, p] of this.pending) p.resolve("no");
            const files = this.checkpoints.files(turn).map((f) => path.relative(root, f).split(path.sep).join("/"));
            const u = usage as Usage | null;
            const cost = typeof u?.cost_usd === "number" ? u.cost_usd : null;
            this.post({ type: "done", turn, model, tokens: u?.total_tokens ?? null, costUsd: cost, byok: u?.byok === true, files, ...(signal.aborted ? { stopped: true } : {}) });
            await this.pushState();
        }
    }

    private onEvent(e: StreamEvent, turn: number, done: (r: { model: string; usage: Usage | null }) => void) {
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
            `Undo Gluon's changes to ${files.length} file${files.length === 1 ? "" : "s"}?`,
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

    // A file an answer changed: before the answer ↔ now.
    private async reviewFile(turn: number, rel: string) {
        const root = this.root;
        if (!root) return;
        const file = path.resolve(root, rel);
        const before = this.checkpoints.before(turn, file);
        if (before === undefined) { await this.openFile(rel); return; }
        await this.review.showChange(turn, file, before, root);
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

    // A code block's "Insert": at the cursor of the editor last used (replacing its selection).
    private async insert(code: string) {
        const editor = vscode.window.activeTextEditor ?? vscode.window.visibleTextEditors.find((e) => e.document.uri.scheme === "file");
        if (!editor) { void vscode.window.showInformationMessage("Open a file and put the cursor where the code should go."); return; }
        await editor.edit((b) => {
            for (const sel of editor.selections) b.replace(sel, code);
        });
        await vscode.window.showTextDocument(editor.document, editor.viewColumn);
    }

    // ── History ─────────────────────────────────────────────────────

    private chats(): ChatSummary[] {
        return this.ctx.workspaceState.get<ChatSummary[]>(CHATS) ?? [];
    }

    // Adds or moves up the conversation in this project's History.
    private async remember(id: string, text: string) {
        const list = this.chats();
        const old = list.find((c) => c.id === id);
        const t = this.targets.find((x) => x.id === this.target);
        const entry: ChatSummary = {
            id,
            title: old?.title ?? (text.replace(/\s+/g, " ").trim().slice(0, 80) || "Chat"),
            target: this.target,
            targetLabel: t ? (t.id === "default" ? `Default${t.detail ? ` · ${t.detail}` : ""}` : t.label) : this.target,
            at: Date.now(),
        };
        await this.ctx.workspaceState.update(CHATS, [entry, ...list.filter((c) => c.id !== id)].slice(0, MAX_CHATS));
    }

    async showHistory() {
        await vscode.commands.executeCommand("gluon.chat.focus");
        this.post({ type: "history", chats: this.chats(), current: this.session?.conversationId ?? this.resumeId ?? undefined });
    }

    // Opens a past chat: its messages, and the next message continues it.
    async openChat(id: string) {
        if (this.running) { this.post({ type: "notice", text: "Stop the current answer first." }); return; }
        const chat = this.chats().find((c) => c.id === id);
        const key = await this.apiKey();
        if (!chat || !key) return;
        let messages: LoadedMessage[];
        try {
            const record = await this.gluon(key).conversations.get(id);
            messages = record.messages
                .filter((m) => (m.role === "user" || m.role === "assistant") && m.text.trim())
                .map((m) => ({ role: m.role === "user" ? "user" as const : "bot" as const, text: m.role === "user" ? stripContext(m.text) : m.text }));
        } catch (err) {
            if (err instanceof GluonError && err.status === 404) {
                await this.ctx.workspaceState.update(CHATS, this.chats().filter((c) => c.id !== id));
                this.post({ type: "notice", text: "That chat isn't on the server any more — removed it from History." });
                return;
            }
            throw err;
        }
        await this.review.closeAll();
        this.checkpoints.clear();
        this.lastSent = null;
        if (chat.target !== this.target && (this.targets.some((t) => t.id === chat.target) || this.targets.length <= 1)) this.target = chat.target;
        this.dropSession();
        this.resumeId = id;
        await this.ctx.workspaceState.update(SAVED, { target: this.target, conversationId: id } satisfies Saved);
        this.post({ type: "load", messages, title: chat.title });
        await this.pushState();
    }

    private async deleteChat(id: string) {
        const chat = this.chats().find((c) => c.id === id);
        if (!chat) return;
        const pick = await vscode.window.showWarningMessage(`Delete "${chat.title}"?`, { modal: true, detail: "It's removed from History and from your Gluon account." }, "Delete");
        if (pick !== "Delete") return;
        const key = await this.apiKey();
        if (key) await this.gluon(key).conversations.delete(id).catch((err) => { if (!(err instanceof GluonError && err.status === 404)) throw err; });
        await this.ctx.workspaceState.update(CHATS, this.chats().filter((c) => c.id !== id));
        if (this.session?.conversationId === id || this.resumeId === id) await this.newChat();
        await this.showHistory();
    }

    // The open chat as Markdown, in a new editor tab.
    async exportChat() {
        const id = this.session?.conversationId ?? this.resumeId;
        const key = await this.apiKey();
        if (!id || !key) { void vscode.window.showInformationMessage("Send a message first — there's nothing to export yet."); return; }
        const file = await this.gluon(key).conversations.export({ id, format: "md" });
        const doc = await vscode.workspace.openTextDocument({ language: "markdown", content: file.text });
        await vscode.window.showTextDocument(doc, { preview: false });
    }

    // ── settings ────────────────────────────────────────────────────

    // The project's .gluon/settings.json (made with an example if there's none).
    async openPermissions() {
        const root = this.root;
        if (!root) return;
        const uri = vscode.Uri.file(path.join(root, ".gluon", "settings.json"));
        const exists = await vscode.workspace.fs.stat(uri).then(() => true, () => false);
        if (!exists) {
            if (!vscode.workspace.isTrusted) { void vscode.window.showInformationMessage("Trust this folder first to make its settings file."); return; }
            await vscode.workspace.fs.createDirectory(vscode.Uri.file(path.dirname(uri.fsPath)));
            const example = { allow: ["npm test", "npm run *"], deny: ["git push*"], autoEdit: false };
            await vscode.workspace.fs.writeFile(uri, Buffer.from(JSON.stringify(example, null, 2) + "\n", "utf8"));
        }
        await vscode.window.showTextDocument(uri);
        this.dropSession(); // read again on the next message
    }

    // Plan & credit in the Gluon app.
    async openBilling() {
        const app = (this.config("appUrl", "") || this.baseUrl).replace(/\/+$/, "");
        await vscode.env.openExternal(vscode.Uri.parse(`${app}/billing`));
    }

    async chooseFolder() {
        const folders = (vscode.workspace.workspaceFolders ?? []).filter((f) => f.uri.scheme === "file");
        if (folders.length < 2) { void vscode.window.showInformationMessage("This workspace has one folder — Gluon works on it."); return; }
        const current = this.root;
        const pick = await vscode.window.showQuickPick(folders.map((f) => ({ label: f.name, description: f.uri.fsPath === current ? "in use" : f.uri.fsPath, folder: f })), { title: "Which folder should Gluon work on?" });
        if (!pick || pick.folder.uri.fsPath === current) return;
        if (this.running) { void vscode.window.showInformationMessage("Stop the current answer first."); return; }
        await this.ctx.workspaceState.update(FOLDER, pick.folder.uri.toString());
        // What ran in the old folder stops.
        this.processes.stopAll();
        this.dropSession();
        await this.newChat();
        this.post({ type: "notice", text: `Working on ${pick.folder.name} — new conversation.` });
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
<title>Gluon Code</title>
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
    if (err instanceof GluonError) return err.status === 401 ? `${err.message} — check your API key (Gluon: Set API Key).` : err.message;
    const msg = String((err as Error)?.message ?? err);
    if (/fetch failed|ECONNREFUSED|ENOTFOUND/i.test(msg)) return `Can't reach the Gluon server (${msg}). Check the gluon.baseUrl setting.`;
    return msg;
}
