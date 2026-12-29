# Owl Bot for Chrome and Edge

A side panel that reads the page you're on and:

- **Highlights what needs your attention**: actions and deadlines, money and costs, risks and warnings, and key points. Each one comes with a short reason, and clicking it scrolls to it on the page.
- **Highlights what you ask for**: "anything about refunds", "every date", "the system requirements". You can also right-click selected text and choose *highlight things like this*.
- **Creates Word documents and saves them to your Owl Bot storage**: a summary of the page, your highlights as notes, or any document you describe. They go to the *Storage* page (`Owl Bot/` folder by default) and are indexed so your chats can search them. You can also download them.

The extension uses your own Owl Bot server through the SDK API (`/api/sdk`) with an `sk-owl-…` key. You can choose your default model, any model you have, or one of your agents.

## Build

```bash
cd sdk/browser
npm install
npm run build        # → dist/
npm run package      # → owlbot-browser-0.1.0.zip (for the stores)
npm run watch        # rebuilds while you edit
```

## Install (developer mode)

1. Open `chrome://extensions` (or `edge://extensions`) and turn on **Developer mode**.
2. Click **Load unpacked** and pick `sdk/browser/dist`.
3. Click the owl in the toolbar (or press **Alt+Shift+O**) to open the panel.
4. Enter your server address (default `http://localhost:3000`), an API key from **Owl Bot → Developer API**, and the web app address (default `http://localhost:5173`, used for *Open Storage*). Then **Save and connect**: the browser asks for permission to talk to your server.

After `npm run build`, click the reload icon on the extension's card to load the new build.

## Permissions

| Permission | Why |
|---|---|
| `sidePanel` | The panel. |
| `tabs` | See the address and title of the tab you're on, so the panel knows which page it's working with. It doesn't give access to the page's content. |
| `activeTab`, `scripting` | Read the page and draw highlights. The script only runs when you click the extension's button or menu, and never by itself on page load. |
| optional site access | Asked per site ("Allow on example.com") when a page wasn't opened through the button, and for your Owl Bot server. |
| `storage` | Your settings. The API key stays on this computer and isn't synced. |
| `contextMenus` | The right-click entries. |

Highlights use the browser's CSS Custom Highlight API, so the page's HTML isn't changed. Browser pages, the extension stores and the PDF viewer can't be read.

## Server endpoints it uses

- `POST /api/sdk/chat` (with the `add_highlights` caller tool), `POST /api/sdk/agents/:id/run`, `POST /api/sdk/tool-results/:id` (sends the highlight results back to the model)
- `GET /api/sdk/models`, `GET /api/sdk/agents`
- `POST /api/sdk/documents/word`: builds the .docx (through the Python document service) and saves it to `<you>/<folder>/` in storage.
- `GET /api/sdk/storage/file?key=`: downloads a file you own.
