import * as vscode from "vscode";
import type { BackgroundProcesses, ProcessInfo } from "../../typescript/src/code/processes";

// Each background process Gluon starts (dev server, docker compose up…)
// gets a terminal tab showing its output live. Closing the tab stops it.
export class ProcessTerminals {
    private open = new Map<string, { terminal: vscode.Terminal; write: vscode.EventEmitter<string>; ended: boolean }>();
    private procs?: BackgroundProcesses;

    attach(procs: BackgroundProcesses) {
        this.procs = procs;
    }

    private enabled() {
        return vscode.workspace.getConfiguration("gluon").get("processesInTerminal", true);
    }

    started(p: ProcessInfo) {
        if (!this.enabled()) return;
        const write = new vscode.EventEmitter<string>();
        const entry = { terminal: undefined as unknown as vscode.Terminal, write, ended: false };
        const pty: vscode.Pseudoterminal = {
            onDidWrite: write.event,
            open: () => write.fire(`\x1b[2m$ ${p.command}\x1b[0m\r\n`),
            // The user closed the tab: stop the process.
            close: () => {
                this.open.delete(p.id);
                if (!entry.ended) void this.procs?.stop(p.id).catch(() => undefined);
            },
            handleInput: (data) => {
                if (entry.ended) return;
                if (data === "\x03") { void this.procs?.stop(p.id).catch(() => undefined); return; } // Ctrl+C
                try { this.procs?.write(p.id, data === "\r" ? "\n" : data); write.fire(data === "\r" ? "\r\n" : data); } catch { /* it ended */ }
            },
        };
        entry.terminal = vscode.window.createTerminal({ name: `Gluon · ${p.id} ${p.name}`.slice(0, 60), pty, iconPath: new vscode.ThemeIcon("hubot"), isTransient: true });
        this.open.set(p.id, entry);
    }

    output(id: string, chunk: string) {
        this.open.get(id)?.write.fire(chunk.replace(/\r?\n/g, "\r\n"));
    }

    exited(p: ProcessInfo) {
        const e = this.open.get(p.id);
        if (!e) return;
        e.ended = true;
        e.write.fire(`\r\n\x1b[2m[${p.id} ended — exit code ${p.exitCode ?? "?"}]\x1b[0m\r\n`);
    }

    show(id: string): boolean {
        const e = this.open.get(id);
        if (!e) return false;
        e.terminal.show(true);
        return true;
    }

    dispose() {
        for (const e of this.open.values()) { e.ended = true; e.terminal.dispose(); e.write.dispose(); }
        this.open.clear();
    }
}
