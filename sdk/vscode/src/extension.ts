// Gluon Code for VS Code: gluon-code's agent in a chat panel. The agent
// core (tools, modes, approvals) is the same one the terminal CLI uses
// (sdk/typescript/src/code/session.ts); this extension draws it and routes
// edits through the editor as diffs you accept or reject.
import * as vscode from "vscode";
import { MODES } from "../../typescript/src/code/session";
import { Gluon, GluonError } from "../../typescript/src/index";
import { ChatController, errorText, KEY_SECRET } from "./chat";
import { activeContext, inRoot } from "./context";
import { EditReview, ORIGINAL, PROPOSED, ReviewDocs } from "./edits";
import { writeCommitMessage } from "./git";
import type { Mode } from "./protocol";

export function activate(ctx: vscode.ExtensionContext) {
    const log = vscode.window.createOutputChannel("Gluon Code");
    const docs = new ReviewDocs();
    const review = new EditReview(docs);
    const chat = new ChatController(ctx, review, log);

    const root = () => chat.root;
    // The selection, or the whole file when nothing is selected.
    const target = () => {
        const r = root();
        return r ? activeContext(r) : null;
    };
    const editorAsk = (verb: (where: string) => string) => async () => {
        const c = target();
        if (!c) { void vscode.window.showInformationMessage("Open a file of the project first."); return; }
        await chat.request(verb(c.text ? "the selected code" : `\`${c.file}\``), c.text ? c : { ...c, id: "file" });
    };

    ctx.subscriptions.push(
        log,
        vscode.window.registerWebviewViewProvider("gluon.chat", chat, { webviewOptions: { retainContextWhenHidden: true } }),
        vscode.workspace.registerTextDocumentContentProvider(PROPOSED, docs),
        vscode.workspace.registerTextDocumentContentProvider(ORIGINAL, docs),

        vscode.commands.registerCommand("gluon.focus", () => vscode.commands.executeCommand("gluon.chat.focus")),
        vscode.commands.registerCommand("gluon.newChat", () => chat.newChat()),
        vscode.commands.registerCommand("gluon.setApiKey", async () => {
            const key = (await vscode.window.showInputBox({
                title: "Gluon API key",
                prompt: "An sk-gluon-… key from Gluon → Developer API → Create key. It's kept in VS Code's secure storage.",
                password: true,
                ignoreFocusOut: true,
                validateInput: (v) => (v.trim() && !v.trim().startsWith("sk-") ? "Gluon keys start with sk-gluon-" : null),
            }))?.trim();
            if (!key) return;
            // Try it on the server before keeping it.
            const baseUrl = vscode.workspace.getConfiguration("gluon").get("baseUrl", "http://localhost:3000");
            const problem = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: "Checking the key with Gluon…" }, () =>
                new Gluon({ apiKey: key, baseUrl }).models.list().then(() => null, (err) => err));
            if (problem instanceof GluonError && (problem.status === 401 || problem.status === 403)) {
                void vscode.window.showErrorMessage(`Gluon didn't accept that key: ${problem.message}`);
                return;
            }
            if (problem) {
                const pick = await vscode.window.showWarningMessage(`Couldn't check the key: ${errorText(problem)}`, "Save it anyway");
                if (pick !== "Save it anyway") return;
            }
            await ctx.secrets.store(KEY_SECRET, key);
            void vscode.window.showInformationMessage(problem ? "Gluon API key saved." : "Gluon API key saved — connected.");
            await chat.pushState();
            await chat.loadTargets();
        }),
        vscode.commands.registerCommand("gluon.signOut", async () => {
            await ctx.secrets.delete(KEY_SECRET);
            void vscode.window.showInformationMessage("Gluon API key removed.");
            await chat.pushState();
        }),
        vscode.commands.registerCommand("gluon.setMode", async () => {
            const pick = await vscode.window.showQuickPick(
                (Object.keys(MODES) as Mode[]).map((m) => ({ label: m[0].toUpperCase() + m.slice(1), description: MODES[m].split(" — ")[1], mode: m })),
                { title: "How much should Gluon ask?" },
            );
            if (pick) chat.setMode(pick.mode);
        }),

        vscode.commands.registerCommand("gluon.explain", editorAsk((w) => `Explain ${w}: what it does, how it works, and anything surprising.`)),
        vscode.commands.registerCommand("gluon.fix", editorAsk((w) => `Find and fix the problems in ${w}. Check the Problems list too.`)),
        vscode.commands.registerCommand("gluon.tests", editorAsk((w) => `Write tests for ${w}, following how this project already tests things. Run them.`)),
        vscode.commands.registerCommand("gluon.addToChat", () => chat.attachSelection()),
        // Explorer / editor tab: the file clicked (and any others selected with it); palette: a picker.
        vscode.commands.registerCommand("gluon.addFileToChat", async (uri?: vscode.Uri, uris?: vscode.Uri[]) => {
            const list = uris?.length ? uris : uri instanceof vscode.Uri ? [uri] : [];
            if (list.length) await chat.attachFiles(list.filter((u) => u.scheme === "file"));
            else await chat.pickFiles();
        }),
        vscode.commands.registerCommand("gluon.addTerminalSelection", () => chat.attachTerminalSelection()),
        vscode.commands.registerCommand("gluon.history", () => chat.showHistory()),
        vscode.commands.registerCommand("gluon.exportChat", () => chat.exportChat().catch((err) => vscode.window.showErrorMessage(`Couldn't export: ${errorText(err)}`))),
        vscode.commands.registerCommand("gluon.stop", () => chat.stop()),
        vscode.commands.registerCommand("gluon.chooseFolder", () => chat.chooseFolder()),
        vscode.commands.registerCommand("gluon.openPermissions", () => chat.openPermissions()),
        vscode.commands.registerCommand("gluon.openBilling", () => chat.openBilling()),
        vscode.commands.registerCommand("gluon.openSettings", () => vscode.commands.executeCommand("workbench.action.openSettings", "@ext:gluon.gluon-code")),
        vscode.commands.registerCommand("gluon.commitMessage", (scm?: { rootUri?: vscode.Uri }) => writeCommitMessage(chat, scm)),
        vscode.commands.registerCommand("gluon.fixDiagnostic", async (uri: vscode.Uri, range: vscode.Range, message: string) => {
            const r = root();
            const file = r ? inRoot(r, uri.fsPath) : null;
            if (!file) return;
            const line = range.start.line + 1;
            await chat.request(`Fix this problem in \`${file}\` at line ${line}: ${message}`, null);
        }),
        vscode.commands.registerCommand("gluon.acceptEdit", () => chat.answerActiveReview("yes")),
        vscode.commands.registerCommand("gluon.rejectEdit", () => chat.answerActiveReview("no")),

        // "Fix with Gluon" on errors and warnings.
        vscode.languages.registerCodeActionsProvider({ scheme: "file" }, {
            provideCodeActions(doc, _range, context) {
                return context.diagnostics
                    .filter((d) => d.severity <= vscode.DiagnosticSeverity.Warning)
                    .slice(0, 1)
                    .map((d) => {
                        const action = new vscode.CodeAction("Fix with Gluon", vscode.CodeActionKind.QuickFix);
                        action.command = { command: "gluon.fixDiagnostic", title: "Fix with Gluon", arguments: [doc.uri, d.range, d.message] };
                        action.diagnostics = [d];
                        return action;
                    });
            },
        }, { providedCodeActionKinds: [vscode.CodeActionKind.QuickFix] }),

        vscode.window.onDidChangeActiveTextEditor(() => chat.pushContext()),
        vscode.window.onDidChangeTextEditorSelection(debounce(() => chat.pushContext(), 250)),
        vscode.workspace.onDidGrantWorkspaceTrust(() => chat.pushState()),
        vscode.workspace.onDidChangeWorkspaceFolders(() => chat.pushState()),
        vscode.workspace.onDidChangeConfiguration((e) => { if (e.affectsConfiguration("gluon")) void chat.pushState().then(() => chat.loadTargets()); }),
        ctx.secrets.onDidChange((e) => { if (e.key === KEY_SECRET) void chat.pushState(); }),
    );
}

export function deactivate() {}

function debounce(fn: () => void, ms: number) {
    let t: ReturnType<typeof setTimeout> | undefined;
    return () => {
        if (t) clearTimeout(t);
        t = setTimeout(fn, ms);
    };
}
