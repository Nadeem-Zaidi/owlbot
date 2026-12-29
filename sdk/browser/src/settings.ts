// The user's settings, in the extension's local storage (never synced: the
// API key stays on this computer).

export type Settings = {
    serverUrl: string;   // the Owl Bot server (its /api/sdk)
    appUrl: string;      // the Owl Bot web app, for "Open in Owl Bot"
    apiKey: string;      // sk-owl-…
    target: string;      // "default" | "m:<provider>|<model>" | "a:<agent id>"
    folder: string;      // where Word documents go in the user's storage
};

export const DEFAULTS: Settings = {
    serverUrl: "http://localhost:3000",
    appUrl: "http://localhost:5173",
    apiKey: "",
    target: "default",
    folder: "Owl Bot",
};

export async function loadSettings(): Promise<Settings> {
    const got = await chrome.storage.local.get(Object.keys(DEFAULTS));
    return { ...DEFAULTS, ...(got as Partial<Settings>) };
}

export async function saveSettings(s: Partial<Settings>): Promise<void> {
    await chrome.storage.local.set(s);
}

export const originOf = (url: string) => {
    try {
        const u = new URL(url);
        return u.protocol === "http:" || u.protocol === "https:" ? `${u.protocol}//${u.host}` : null;
    } catch {
        return null;
    }
};

// Chrome's own pages, the stores and the PDF viewer can't be read by extensions.
export function readable(url: string | undefined): boolean {
    if (!url) return false;
    if (!/^https?:/i.test(url)) return false;
    return !/^https:\/\/(chromewebstore\.google\.com|chrome\.google\.com\/webstore|microsoftedge\.microsoft\.com\/addons)/i.test(url);
}
