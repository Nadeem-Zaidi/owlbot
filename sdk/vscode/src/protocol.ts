// Messages between the extension and the chat view (webview/main.ts).

export type Mode = "ask" | "edits" | "auto";
export type PlanStep = { step: string; status: "pending" | "in_progress" | "done" };

// An entry in the model / agent picker.
export type Target = { id: string; label: string; group: string; detail?: string };

export type ViewState = {
    hasKey: boolean;
    hasFolder: boolean;
    trusted: boolean;
    mode: Mode;
    targets: Target[];
    target: string;          // a Target id
    busy: boolean;
    baseUrl: string;
};

export type ContextChip = { id: string; label: string; title: string; auto: boolean };

export type ToView =
    | { type: "state"; state: ViewState }
    | { type: "context"; chips: ContextChip[] }
    | { type: "user"; text: string; chips: string[]; turn: number }
    | { type: "text"; delta: string; turn: number }
    | { type: "activity"; line: string; turn: number }
    | { type: "command"; command: string; exitCode: number | null; output: string; turn: number }
    | { type: "plan"; steps: PlanStep[]; turn: number }
    | { type: "approval"; id: string; kind: "edit" | "command"; title: string; detail: string; canAlways: boolean; turn: number }
    | { type: "approvalDone"; id: string; answer: "yes" | "no" | "always" }
    | { type: "done"; turn: number; model: string; tokens: number | null; files: string[]; stopped?: boolean }
    | { type: "error"; message: string; turn?: number }
    | { type: "notice"; text: string }
    | { type: "undone"; turn: number; count: number }
    | { type: "clear" }
    | { type: "prefill"; text: string; send: boolean };

export type FromView =
    | { type: "ready" }
    | { type: "send"; text: string; useActive: boolean }
    | { type: "stop" }
    | { type: "answer"; id: string; answer: "yes" | "no" | "always" }
    | { type: "openDiff"; id: string }
    | { type: "setMode"; mode: Mode }
    | { type: "setTarget"; id: string }
    | { type: "newChat" }
    | { type: "setKey" }
    | { type: "detach"; id: string }
    | { type: "undo"; turn: number }
    | { type: "openFile"; path: string; line?: number }
    | { type: "openLink"; href: string }
    | { type: "trust" }
    | { type: "openFolder" }
    | { type: "refreshTargets" };
