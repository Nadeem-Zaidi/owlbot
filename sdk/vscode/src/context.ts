import * as path from "node:path";
import * as vscode from "vscode";

// What the user is looking at, added to a message so "this function" or
// "the error here" means something. Only the selection's text is sent; for
// a whole file just its path (the agent reads it if it needs to).

export type EditorContext = {
    id: string;
    // selection: part of a file · file: a whole file attached · terminal: terminal output
    // · problems: the Problems list of a file
    kind?: "selection" | "file" | "terminal" | "problems";
    file: string;          // relative to the project root ("" for the terminal)
    startLine?: number;    // 1-based, with a selection
    endLine?: number;
    language: string;
    text?: string;         // the selected text, the file's text or the output
};

const MAX_SELECTION = 20_000;
const MAX_ATTACHED_FILE = 60_000;

export const contextLabel = (c: EditorContext) =>
    c.kind === "terminal" ? "Terminal output"
        : c.kind === "problems" ? `Problems · ${path.posix.basename(c.file)}`
        : c.startLine ? `${path.posix.basename(c.file)}:${c.startLine}${c.endLine && c.endLine !== c.startLine ? `–${c.endLine}` : ""}` : path.posix.basename(c.file);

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
        kind: "selection",
        startLine: sel.start.line + 1,
        endLine: sel.end.character === 0 && sel.end.line > sel.start.line ? sel.end.line : sel.end.line + 1,
        text: editor.document.getText(sel).slice(0, MAX_SELECTION),
    };
}

// A whole file of the project, attached to the next message.
export async function fileContext(root: string, uri: vscode.Uri, id: string): Promise<EditorContext> {
    const file = inRoot(root, uri.fsPath);
    if (!file) throw new Error("Only files inside the project folder can be added.");
    const bytes = await vscode.workspace.fs.readFile(uri);
    if (bytes.subarray(0, 8000).includes(0)) throw new Error(`${file} is a binary file.`);
    let text = Buffer.from(bytes).toString("utf8");
    if (text.length > MAX_ATTACHED_FILE) text = `${text.slice(0, MAX_ATTACHED_FILE)}\n…[cut: the file is longer; read_file has the rest]`;
    const doc = vscode.workspace.textDocuments.find((d) => d.uri.toString() === uri.toString());
    return { id, kind: "file", file, language: doc?.languageId ?? (path.extname(file).slice(1) || "text"), text };
}

// Text copied from the terminal, attached to the next message.
export function terminalContext(text: string, id: string): EditorContext {
    return { id, kind: "terminal", file: "", language: "text", text: text.slice(-MAX_SELECTION) };
}

const CONTEXT_END = "\n\n---\n\n";
const CONTEXT_START = /^(The user has |Selected in the editor |Attached file |Output from the terminal|Errors and warnings VS Code shows |You are Gluon Code)/;

// The text put in front of the user's message.
export function contextPrompt(items: EditorContext[]): string {
    if (!items.length) return "";
    const parts = items.map((c) => {
        if (!c.text) return `The user has ${c.file} open in the editor.`;
        const fence = c.text.includes("```") ? "````" : "```";
        const block = `${fence}${c.language}\n${c.text}\n${fence}`;
        if (c.kind === "terminal") return `Output from the terminal:\n${block}`;
        if (c.kind === "file") return `Attached file ${c.file}:\n${block}`;
        if (c.kind === "problems") return `Errors and warnings VS Code shows for ${c.file}:\n${block}`;
        return `Selected in the editor (${c.file}, lines ${c.startLine}–${c.endLine}):\n${block}`;
    });
    return `${parts.join("\n\n")}${CONTEXT_END}`;
}

// A sent message without the editor context put in front of it (for a chat opened from History).
export function stripContext(text: string): string {
    if (!CONTEXT_START.test(text)) return text;
    const i = text.lastIndexOf(CONTEXT_END);
    return i < 0 ? text : text.slice(i + CONTEXT_END.length);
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
