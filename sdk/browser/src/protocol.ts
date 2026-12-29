// Messages between the side panel and the page (content.ts).

export type Block = { id: number; tag: string; text: string };

export type PageText = {
    title: string;
    url: string;
    lang: string;
    blocks: Block[];
    // The page had more text than is sent.
    truncated: boolean;
    // What the user selected on the page, if anything.
    selection: string;
};

export type HighlightItem = { id: string; block: number; quote: string; category: number };
export type HighlightRequest = { type: "highlight"; items: HighlightItem[]; colors: string[] };
export type HighlightResult = { found: string[]; missing: string[]; unsupported?: boolean };

export type ToContent =
    | { type: "ping" }
    | { type: "extract" }
    | HighlightRequest
    | { type: "reveal"; id: string }
    | { type: "clear" };

// From the background worker to the panel.
export type ToPanel = { type: "run"; mode: "attention" } | { type: "run"; mode: "selection"; text: string };
