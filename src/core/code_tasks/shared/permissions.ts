// Which commands owlbot-code may run without asking, from settings files:
//   ~/.owlbot/settings.json            yours, for every project
//   <project>/.owlbot/settings.json    this project's (wins on autoEdit)
// {
//   "allow": ["npm test", "npm run *", "git status"],   run these without asking
//   "deny":  ["git push*", "rm *"],                      never run these
//   "autoEdit": true                                     edit files without asking
// }
// A pattern matches the whole command; * matches anything. "allow" only
// covers simple commands — anything chained, piped or redirected (&& ; | > `
// $()) is always asked about. "deny" is checked against each part of a chain.
import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export type Settings = { allow?: string[]; deny?: string[]; autoEdit?: boolean };
export type Decision = { decision: "allow" | "deny" | "ask"; rule?: string };

const SETTINGS = path.join(".owlbot", "settings.json");
// Read-only and always safe to run.
export const DEFAULT_ALLOW = ["git status", "git diff", "pwd"];

const normalize = (c: string) => c.trim().replace(/\s+/g, " ");
// Chains, pipes, redirects, substitutions, background jobs.
const COMPOUND = /[;&|<>`\n\r]|\$\(/;

export function patternToRegExp(pattern: string): RegExp {
    const parts = normalize(pattern).split("*").map((p) => p.replace(/[.+?^${}()|[\]\\]/g, "\\$&"));
    return new RegExp(`^${parts.join(".*")}$`, process.platform === "win32" ? "i" : "");
}

// The commands a chained command line runs, roughly (enough to apply "deny").
export const parts = (command: string) => command.split(/&&|\|\||[;|\n\r&]/).map(normalize).filter(Boolean);

export class Permissions {
    private allowRe: { rule: string; re: RegExp }[];
    private denyRe: { rule: string; re: RegExp }[];

    constructor(readonly allow: string[], readonly deny: string[], readonly autoEdit: boolean, private projectFile: string | null = null) {
        this.allowRe = allow.map((rule) => ({ rule, re: patternToRegExp(rule) }));
        this.denyRe = deny.map((rule) => ({ rule, re: patternToRegExp(rule) }));
    }

    // Your settings and the project's, merged (lists add up).
    static async load(root: string, home = os.homedir()): Promise<Permissions> {
        const read = async (file: string): Promise<Settings> => {
            const text = await fs.readFile(file, "utf8").catch(() => null);
            if (text === null) return {};
            try { return JSON.parse(text) as Settings; } catch (err) { throw new Error(`${file} isn't valid JSON: ${(err as Error).message}`); }
        };
        const projectFile = path.join(root, SETTINGS);
        const [user, project] = await Promise.all([read(path.join(home, SETTINGS)), read(projectFile)]);
        const list = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && !!x.trim()) : []);
        return new Permissions(
            [...DEFAULT_ALLOW, ...list(user.allow), ...list(project.allow)],
            [...list(user.deny), ...list(project.deny)],
            (project.autoEdit ?? user.autoEdit) === true,
            projectFile,
        );
    }

    decide(command: string): Decision {
        const whole = normalize(command);
        for (const p of [whole, ...parts(command)]) {
            const hit = this.denyRe.find((d) => d.re.test(p));
            if (hit) return { decision: "deny", rule: hit.rule };
        }
        if (COMPOUND.test(command)) return { decision: "ask" };
        const ok = this.allowRe.find((a) => a.re.test(whole));
        return ok ? { decision: "allow", rule: ok.rule } : { decision: "ask" };
    }

    // "Always allow" from the prompt: saved to the project's settings file.
    async remember(command: string): Promise<string | null> {
        const rule = normalize(command);
        if (!this.projectFile || COMPOUND.test(rule)) return null;
        let current: Settings = {};
        try { current = JSON.parse(await fs.readFile(this.projectFile, "utf8")) as Settings; } catch { /* new file */ }
        const allow = Array.isArray(current.allow) ? current.allow : [];
        if (!allow.includes(rule)) allow.push(rule);
        await fs.mkdir(path.dirname(this.projectFile), { recursive: true });
        await fs.writeFile(this.projectFile, JSON.stringify({ ...current, allow }, null, 2) + "\n", "utf8");
        this.allowRe.push({ rule, re: patternToRegExp(rule) });
        (this.allow as string[]).push(rule);
        return this.projectFile;
    }

    // Whether "always allow" can be offered for this command.
    canRemember(command: string): boolean {
        return !!this.projectFile && !COMPOUND.test(command);
    }
}
