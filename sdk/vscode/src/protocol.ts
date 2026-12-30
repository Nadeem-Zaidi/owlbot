// Messages between the extension and the chat view (webview/main.ts).

export type Mode = "ask" | "edits" | "auto";
export type PlanStep = { step: string; status: "pending" | "in_progress" | "done" };

// An entry in the model / agent picker.
export type Target = { id: string; label: string; group: string; detail?: string };

export type ViewState = {
    hasKey: boolean;
    hasFolder: boolean;
    folder: string;          // the project folder's name
    folders: number;         // folders in the workspace (more than 1: it can be changed)
    trusted: boolean;
    mode: Mode;
    targets: Target[];
    target: string;          // a Target id
    busy: boolean;
    baseUrl: string;
};

export type ContextChip = { id: string; label: string; title: string; auto: boolean };

// A pasted or attached image, base64 without the data: prefix.
export type ImageAttachment = { name: string; mediaType: "image/png" | "image/jpeg" | "image/gif" | "image/webp"; data: string };

// A past chat of this project (the History list).
export type ChatSummary = { id: string; title: string; target: string; targetLabel: string; at: number };

// A background process Gluon started (dev server, docker compose up…).
export type ProcessView = { id: string; name: string; command: string; running: boolean; exitCode: number | null };

// A message of a past chat, when it's opened again.
export type LoadedMessage = { role: "user" | "bot"; text: string };

export type ToView =
    | { type: "state"; state: ViewState }
    | { type: "context"; chips: ContextChip[] }
    | { type: "user"; text: string; chips: string[]; turn: number }
    | { type: "text"; delta: string; turn: number }
    | { type: "activity"; line: string; turn: number }
    // A command: starts, its output streams in, then it ends (command).
    | { type: "commandStart"; id: string; command: string; turn: number }
    | { type: "commandOutput"; id: string; chunk: string }
    | { type: "command"; id?: string; command: string; exitCode: number | null; output: string; turn: number; timedOut?: boolean }
    | { type: "processes"; list: ProcessView[] }
    | { type: "plan"; steps: PlanStep[]; turn: number }
    | { type: "approval"; id: string; kind: "edit" | "command"; title: string; detail: string; canAlways: boolean; turn: number }
    | { type: "approvalDone"; id: string; answer: "yes" | "no" | "always" }
    | { type: "done"; turn: number; model: string; tokens: number | null; costUsd: number | null; byok: boolean; files: string[]; stopped?: boolean }
    // action "billing": out of credit or no plan (a button opens Plan & credit).
    | { type: "error"; message: string; turn?: number; action?: "billing" | "setKey" }
    | { type: "notice"; text: string }
    | { type: "undone"; turn: number; count: number }
    | { type: "clear" }
    | { type: "load"; messages: LoadedMessage[]; title: string }
    | { type: "history"; chats: ChatSummary[]; current?: string }
    | { type: "image"; image: ImageAttachment }
    | { type: "prefill"; text: string; send: boolean };

export type FromView =
    | { type: "ready" }
    | { type: "send"; text: string; useActive: boolean; images?: ImageAttachment[] }
    | { type: "stop" }
    | { type: "retry" }
    | { type: "answer"; id: string; answer: "yes" | "no" | "always" }
    | { type: "setMode"; mode: Mode }
    | { type: "setTarget"; id: string }
    | { type: "newChat" }
    | { type: "setKey" }
    | { type: "detach"; id: string }
    | { type: "attach" }                            // the + button: file, image, terminal, problems
    | { type: "pickFile" }                          // "@" in the box
    | { type: "undo"; turn: number }
    | { type: "reviewFile"; turn: number; path: string }
    | { type: "openFile"; path: string; line?: number }
    | { type: "openLink"; href: string }
    | { type: "insert"; code: string }
    | { type: "history" }
    | { type: "openChat"; id: string }
    | { type: "deleteChat"; id: string }
    | { type: "export" }
    | { type: "permissions" }
    | { type: "billing" }
    | { type: "chooseFolder" }
    | { type: "stopProcess"; id: string }
    | { type: "showProcess"; id: string }
    | { type: "trust" }
    | { type: "openFolder" }
    | { type: "refreshTargets" };
