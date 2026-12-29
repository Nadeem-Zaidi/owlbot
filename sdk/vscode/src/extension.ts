// Owl Bot Code for VS Code: owlbot-code's agent in a chat panel. The agent
// core (tools, modes, approvals) is the same one the terminal CLI uses
// (sdk/typescript/src/code/session.ts); this extension draws it and routes
// edits through the editor as diffs you accept or reject.
import * as vscode from "vscode";
import { MODES } from "../../typescript/src/code/session";
import { ChatController } from "./chat";
import { activeContext, inRoot } from "./context";
import { EditReview, ORIGINAL, PROPOSED, ReviewDocs } from "./edits";
import type { Mode } from "./protocol";

export function activate(ctx: vscode.ExtensionContext) {
    const log = vscode.window.createOutputChannel("Owl Bot Code");
    const docs = new ReviewDocs();
    const review = new EditReview(docs);
    const chat = new ChatController(ctx, review, log);

    const root = () => vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? null;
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
        vscode.window.registerWebviewViewProvider("owlbot.chat", chat, { webviewOptions: { retainContextWhenHidden: true } }),
        vscode.workspace.registerTextDocumentContentProvider(PROPOSED, docs),
        vscode.workspace.registerTextDocumentContentProvider(ORIGINAL, docs),

        vscode.commands.registerCommand("owlbot.focus", () => vscode.commands.executeCommand("owlbot.chat.focus")),
        vscode.commands.registerCommand("owlbot.newChat", () => chat.newChat()),
        vscode.commands.registerCommand("owlbot.setApiKey", async () => {
            const key = await vscode.window.showInputBox({
                title: "Owl Bot API key",
                prompt: "An sk-owl-… key from Owl Bot → Developer API → Create key. It's kept in VS Code's secure storage.",
                password: true,
                ignoreFocusOut: true,
                validateInput: (v) => (v.trim() && !v.trim().startsWith("sk-owl-") ? "Owl Bot keys start with sk-owl-" : null),
            });
            if (!key?.trim()) return;
            await ctx.secrets.store("owlbot.apiKey", key.trim());
            void vscode.window.showInformationMessage("Owl Bot API key saved.");
            await chat.pushState();
            await chat.loadTargets();
        }),
        vscode.commands.registerCommand("owlbot.signOut", async () => {
            await ctx.secrets.delete("owlbot.apiKey");
            void vscode.window.showInformationMessage("Owl Bot API key removed.");
            await chat.pushState();
        }),
        vscode.commands.registerCommand("owlbot.setMode", async () => {
            const pick = await vscode.window.showQuickPick(
                (Object.keys(MODES) as Mode[]).map((m) => ({ label: m[0].toUpperCase() + m.slice(1), description: MODES[m].split(" — ")[1], mode: m })),
                { title: "How much should Owl Bot ask?" },
            );
            if (pick) chat.setMode(pick.mode);
        }),

        vscode.commands.registerCommand("owlbot.explain", editorAsk((w) => `Explain ${w}: what it does, how it works, and anything surprising.`)),
        vscode.commands.registerCommand("owlbot.fix", editorAsk((w) => `Find and fix the problems in ${w}. Check the Problems list too.`)),
        vscode.commands.registerCommand("owlbot.tests", editorAsk((w) => `Write tests for ${w}, following how this project already tests things. Run them.`)),
        vscode.commands.registerCommand("owlbot.addToChat", () => chat.attachSelection()),
        vscode.commands.registerCommand("owlbot.fixDiagnostic", async (uri: vscode.Uri, range: vscode.Range, message: string) => {
            const r = root();
            const file = r ? inRoot(r, uri.fsPath) : null;
            if (!file) return;
            const line = range.start.line + 1;
            await chat.request(`Fix this problem in \`${file}\` at line ${line}: ${message}`, null);
        }),
        vscode.commands.registerCommand("owlbot.acceptEdit", () => chat.answerActiveReview("yes")),
        vscode.commands.registerCommand("owlbot.rejectEdit", () => chat.answerActiveReview("no")),

        // "Fix with Owl Bot" on errors and warnings.
        vscode.languages.registerCodeActionsProvider({ scheme: "file" }, {
            provideCodeActions(doc, _range, context) {
                return context.diagnostics
                    .filter((d) => d.severity <= vscode.DiagnosticSeverity.Warning)
                    .slice(0, 1)
                    .map((d) => {
                        const action = new vscode.CodeAction("Fix with Owl Bot", vscode.CodeActionKind.QuickFix);
                        action.command = { command: "owlbot.fixDiagnostic", title: "Fix with Owl Bot", arguments: [doc.uri, d.range, d.message] };
                        action.diagnostics = [d];
                        return action;
                    });
            },
        }, { providedCodeActionKinds: [vscode.CodeActionKind.QuickFix] }),

        vscode.window.onDidChangeActiveTextEditor(() => chat.pushContext()),
        vscode.window.onDidChangeTextEditorSelection(debounce(() => chat.pushContext(), 250)),
        vscode.workspace.onDidGrantWorkspaceTrust(() => chat.pushState()),
        vscode.workspace.onDidChangeWorkspaceFolders(() => chat.pushState()),
        vscode.workspace.onDidChangeConfiguration((e) => { if (e.affectsConfiguration("owlbot")) void chat.pushState().then(() => chat.loadTargets()); }),
        ctx.secrets.onDidChange((e) => { if (e.key === "owlbot.apiKey") void chat.pushState(); }),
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
