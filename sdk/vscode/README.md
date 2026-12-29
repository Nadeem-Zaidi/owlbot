# Owl Bot Code for VS Code

A coding agent in a VS Code side panel, running on your Owl Bot models and agents. It reads and searches your project, proposes edits as diffs for you to accept or reject, and runs commands with your approval. It is the same agent as the `owlbot-code` terminal command: same tools, same modes, same `.owlbot/settings.json` rules.

## Set up

1. Install the extension (see "Build" below for a `.vsix`).
2. In Owl Bot, open **Developer API** and choose **Create key**.
3. In VS Code, run **Owl Bot: Set API Key** and paste the `sk-owl-…` key. VS Code keeps it in its secure storage.
4. If your server isn't on `http://localhost:3000`, set **owlbot.baseUrl** in Settings.

Open the panel with the owl icon in the activity bar, or press `Ctrl+Alt+O` (`Cmd+Alt+O` on a Mac).

## Using it

- **Ask or instruct.** Type in the box. The file you have open and its selection are sent along; they show as a chip above the box, and **×** removes it. `Ctrl+Alt+L` adds the selection as an extra chip.
- **Review edits.** Each edit opens as a diff, with the file as it is on the left and Owl Bot's version on the right. Accept or reject it in the chat card, or with the ✓ and ✗ buttons in the diff's title bar. Accepted edits go through the editor, so `Ctrl+Z` works.
- **Undo a whole answer.** Under each answer that changed files, **Undo these changes** puts every file back the way it was before that answer.
- **Commands.** Each command asks first and shows its output in the chat. The **Owl Bot Code** Output panel has everything.
- **Modes**, at the top of the panel or by clicking the status-bar item:

  | Mode | Edits | Commands |
  |---|---|---|
  | Ask | ask first | ask first |
  | Edits | run without asking | ask first |
  | Auto | run without asking | run without asking |

  In every mode, `deny` rules in `.owlbot/settings.json` still block commands.
- **Model or agent.** Use the picker at the top. It lists the app's models, models on your own keys, and your Owl Bot agents. Changing it starts a new conversation.
- **From the editor.** Right-click and choose **Owl Bot → Explain This / Fix This / Write Tests for This**. On a red or yellow squiggle, the light bulb offers **Fix with Owl Bot**.
- **Problems.** The agent can read VS Code's Problems list (type and lint errors) to find what's broken and to check its own fixes.

## Safety

- In a folder you haven't trusted (Workspace Trust), Owl Bot can only read and search. It can't edit files or run commands.
- Paths are limited to the open folder, including through links.
- A file with unsaved changes isn't edited. Owl Bot asks you to save it first, so your own changes are never overwritten.
- Project rules go in `.owlbot/settings.json`:

  ```json
  { "allow": ["npm test", "npm run *"], "deny": ["git push*"], "autoEdit": false }
  ```

  Project instructions go in `OWLBOT.md` (or `AGENTS.md`) at the root of the folder.

## Build

```bash
cd sdk/vscode
npm install
npm run build        # bundles dist/extension.js and dist/webview.js
npm run package      # makes owlbot-code-<version>.vsix
code --install-extension owlbot-code-0.1.0.vsix
```

To develop it, open `sdk/vscode` in VS Code, run `npm run watch`, and press `F5`. The agent core is in `sdk/typescript/src/code/session.ts`, shared with the terminal CLI.
