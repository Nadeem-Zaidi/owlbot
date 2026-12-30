// The extension's background worker: the toolbar button opens the side panel,
// and the right-click menu starts a run there.
import type { ToPanel } from "./protocol";

chrome.runtime.onInstalled.addListener(() => {
    void chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
    chrome.contextMenus.create({ id: "gluon-attention", title: "Gluon: what needs my attention here?", contexts: ["page"] });
    chrome.contextMenus.create({ id: "gluon-selection", title: "Gluon: highlight things like “%s”", contexts: ["selection"] });
});

// A run the panel picks up when it opens (it may not be open yet).
let queued: ToPanel | null = null;

chrome.contextMenus.onClicked.addListener((info, tab) => {
    if (!tab?.id || tab.windowId === undefined) return;
    queued = info.menuItemId === "gluon-selection" && info.selectionText
        ? { type: "run", mode: "selection", text: info.selectionText }
        : { type: "run", mode: "attention" };
    // Opening needs the click's user gesture, so it happens right here.
    void chrome.sidePanel.open({ windowId: tab.windowId });
    // An open panel gets it now; a panel that's starting asks for it.
    void chrome.runtime.sendMessage(queued).then(() => { queued = null; }, () => undefined);
});

chrome.runtime.onMessage.addListener((m: { type: string }, _sender, reply) => {
    if (m.type === "panel-ready") {
        reply(queued);
        queued = null;
    }
    return false;
});
