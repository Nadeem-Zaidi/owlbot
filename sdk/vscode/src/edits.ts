import * as path from "node:path";
import * as vscode from "vscode";

// Edits the agent wants to make, shown as VS Code diffs (the file as it is ↔
// the proposed file), and written through the editor so Ctrl+Z works.

export const PROPOSED = "gluon-proposed";
export const ORIGINAL = "gluon-original";

const samePath = (a: string, b: string) => (process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b);

// Holds the text of the virtual documents the diffs show.
export class ReviewDocs implements vscode.TextDocumentContentProvider {
    private texts = new Map<string, string>();
    private changed = new vscode.EventEmitter<vscode.Uri>();
    readonly onDidChange = this.changed.event;

    provideTextDocumentContent(uri: vscode.Uri): string {
        return this.texts.get(uri.toString()) ?? "";
    }

    put(uri: vscode.Uri, text: string) {
        this.texts.set(uri.toString(), text);
        this.changed.fire(uri);
    }

    drop(uri: vscode.Uri) {
        this.texts.delete(uri.toString());
    }
}

export class EditReview {
    // review id → the two documents of its diff
    private open = new Map<string, { original: vscode.Uri; proposed: vscode.Uri }>();

    constructor(private docs: ReviewDocs) {}

    // Opens the diff for an edit waiting for approval.
    async show(id: string, file: string, before: string, after: string, root: string) {
        const name = path.basename(file);
        const rel = path.relative(root, file).split(path.sep).join("/");
        // The path keeps the file's extension, so the diff gets syntax colours.
        const original = vscode.Uri.from({ scheme: ORIGINAL, path: `/${id}/${name}` });
        const proposed = vscode.Uri.from({ scheme: PROPOSED, path: `/${id}/${name}` });
        this.docs.put(original, before);
        this.docs.put(proposed, after);
        this.open.set(id, { original, proposed });
        await vscode.commands.executeCommand("setContext", "gluon.reviewing", true);
        await vscode.commands.executeCommand("vscode.diff", original, proposed, `${rel} ↔ Gluon's change`, { preview: true, preserveFocus: false });
    }

    // The review the focused diff editor belongs to.
    activeId(): string | undefined {
        const uri = vscode.window.activeTextEditor?.document.uri;
        if (!uri || uri.scheme !== PROPOSED) return undefined;
        return uri.path.split("/")[1];
    }

    async close(id: string) {
        const r = this.open.get(id);
        if (!r) return;
        this.open.delete(id);
        const tabs = vscode.window.tabGroups.all.flatMap((g) => g.tabs).filter((t) =>
            t.input instanceof vscode.TabInputTextDiff && t.input.modified.toString() === r.proposed.toString());
        if (tabs.length) await vscode.window.tabGroups.close(tabs, true);
        this.docs.drop(r.original);
        this.docs.drop(r.proposed);
        if (!this.open.size) await vscode.commands.executeCommand("setContext", "gluon.reviewing", false);
    }

    // After an answer: the file as it was before the answer ↔ the file now.
    async showChange(turn: number, file: string, before: string | null, root: string) {
        const rel = path.relative(root, file).split(path.sep).join("/");
        const original = vscode.Uri.from({ scheme: ORIGINAL, path: `/turn-${turn}/${path.basename(file)}` });
        this.docs.put(original, before ?? "");
        const now = vscode.Uri.file(file);
        const exists = await vscode.workspace.fs.stat(now).then(() => true, () => false);
        if (!exists) { void vscode.window.showInformationMessage(`${rel} doesn't exist any more.`); return; }
        await vscode.commands.executeCommand("vscode.diff", original, now, `${rel} — before ↔ now${before === null ? " (new file)" : ""}`, { preview: true });
    }

    async closeAll() {
        for (const id of [...this.open.keys()]) await this.close(id);
    }
}

// What each turn changed, so the turn can be undone. null: the file was new.
export class Checkpoints {
    private turns = new Map<number, Map<string, string | null>>();

    record(turn: number, file: string, before: string | null) {
        let files = this.turns.get(turn);
        if (!files) this.turns.set(turn, (files = new Map()));
        // Keep the state from before the turn's first change to the file.
        if (![...files.keys()].some((f) => samePath(f, file))) files.set(file, before);
    }

    // The file before the turn changed it (null: it was new; undefined: not changed).
    before(turn: number, file: string): string | null | undefined {
        const files = this.turns.get(turn);
        if (!files) return undefined;
        for (const [f, b] of files) if (samePath(f, file)) return b;
        return undefined;
    }

    files(turn: number): string[] {
        return [...(this.turns.get(turn)?.keys() ?? [])];
    }

    // Puts the files back as they were before the turn.
    async undo(turn: number): Promise<number> {
        const files = this.turns.get(turn);
        if (!files) return 0;
        for (const [file, before] of files) {
            const uri = vscode.Uri.file(file);
            if (before === null) await vscode.workspace.fs.delete(uri, { useTrash: true }).then(undefined, () => undefined);
            else await replaceFile(uri, before);
        }
        this.turns.delete(turn);
        return files.size;
    }

    clear() {
        this.turns.clear();
    }
}

async function replaceFile(uri: vscode.Uri, content: string) {
    const doc = await vscode.workspace.openTextDocument(uri);
    const edit = new vscode.WorkspaceEdit();
    edit.replace(uri, doc.validateRange(new vscode.Range(0, 0, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER)), content);
    if (!(await vscode.workspace.applyEdit(edit))) throw new Error(`VS Code couldn't change ${vscode.workspace.asRelativePath(uri)}.`);
    await doc.save();
}

// The tools' writeFile: through the editor (undo works, open tabs update).
export function editorWriter(checkpoints: Checkpoints, turn: () => number) {
    return async (file: string, content: string, before: string | null) => {
        const uri = vscode.Uri.file(file);
        const open = vscode.workspace.textDocuments.find((d) => d.uri.scheme === "file" && samePath(d.uri.fsPath, file));
        if (open?.isDirty) {
            throw new Error(`${vscode.workspace.asRelativePath(uri)} has unsaved changes in the editor. Ask the user to save or discard them, then read the file again.`);
        }
        checkpoints.record(turn(), file, before);
        if (before === null) {
            await vscode.workspace.fs.createDirectory(vscode.Uri.file(path.dirname(file)));
            await vscode.workspace.fs.writeFile(uri, Buffer.from(content, "utf8"));
            return;
        }
        await replaceFile(uri, content);
    };
}
