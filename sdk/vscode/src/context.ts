import * as path from "node:path";
import * as vscode from "vscode";

// What the user is looking at, added to a message so "this function" or
// "the error here" means something. Only the selection's text is sent; for
// a whole file just its path (the agent reads it if it needs to).

export type EditorContext = {
    id: string;
    file: string;          // relative to the project root
    startLine?: number;    // 1-based, with a selection
    endLine?: number;
    language: string;
    text?: string;         // the selected text
};

const MAX_SELECTION = 20_000;

export const contextLabel = (c: EditorContext) =>
    c.startLine ? `${path.posix.basename(c.file)}:${c.startLine}${c.endLine && c.endLine !== c.startLine ? `–${c.endLine}` : ""}` : path.posix.basename(c.file);

export function inRoot(root: string, file: string): string | null {
    const rel = path.relative(root, file);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return null;
    return rel.split(path.sep).join("/");
}

// The active editor's file and selection (null: no editor, or a file outside the project).
export function activeContext(root: string, editor = vscode.window.activeTextEditor, wholeSelection = true): EditorContext | null {
    if (!editor || editor.document.uri.scheme !== "file") return null;
    const file = inRoot(root, editor.document.uri.fsPath);
    if (!file) return null;
    const sel = editor.selection;
    const base = { id: `active`, file, language: editor.document.languageId };
    if (!wholeSelection || sel.isEmpty) return base;
    return {
        ...base,
        startLine: sel.start.line + 1,
        endLine: sel.end.character === 0 && sel.end.line > sel.start.line ? sel.end.line : sel.end.line + 1,
        text: editor.document.getText(sel).slice(0, MAX_SELECTION),
    };
}

// The text put in front of the user's message.
export function contextPrompt(items: EditorContext[]): string {
    if (!items.length) return "";
    const parts = items.map((c) => {
        if (!c.text) return `The user has ${c.file} open in the editor.`;
        const where = `${c.file}, lines ${c.startLine}–${c.endLine}`;
        const fence = c.text.includes("```") ? "````" : "```";
        return `Selected in the editor (${where}):\n${fence}${c.language}\n${c.text}\n${fence}`;
    });
    return `${parts.join("\n\n")}\n\n---\n\n`;
}

// The Problems list (errors and warnings) as a tool for the agent.
export function problemsTool(root: string) {
    return {
        description: "Lists the errors and warnings VS Code shows in the Problems panel (type errors, lint errors), for one file or the whole project. Use it to find what's broken and to check your fixes.",
        parallel: true,
        parameters: {
            type: "object" as const,
            properties: { path: { type: "string", description: "A file relative to the project root (default: every file)" } },
            required: [],
        },
        run: async (a: { path?: string }) => {
            const want = typeof a.path === "string" && a.path.trim() ? path.resolve(root, a.path.trim()) : null;
            const lines: string[] = [];
            for (const [uri, diags] of vscode.languages.getDiagnostics()) {
                if (uri.scheme !== "file") continue;
                const rel = inRoot(root, uri.fsPath);
                if (!rel || (want && path.resolve(uri.fsPath) !== want)) continue;
                for (const d of diags) {
                    if (d.severity > vscode.DiagnosticSeverity.Warning) continue;
                    const sev = d.severity === vscode.DiagnosticSeverity.Error ? "error" : "warning";
                    lines.push(`${rel}:${d.range.start.line + 1}:${d.range.start.character + 1}: ${sev}${d.source ? ` (${d.source})` : ""}: ${d.message.split("\n")[0]}`);
                    if (lines.length >= 300) break;
                }
            }
            return lines.length ? lines.join("\n") : want ? "No errors or warnings in that file." : "No errors or warnings.";
        },
    };
}
