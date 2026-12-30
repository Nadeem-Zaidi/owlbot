# Gluon Code for VS Code

A coding agent in a VS Code side panel, running on your Gluon models and agents. It reads and searches your project, proposes edits as diffs for you to accept or reject, and runs commands with your approval. It is the same agent as the `gluon-code` terminal command: same tools, same modes, same `.gluon/settings.json` rules.

## Set up

1. Install the extension (see "Build" below for a `.vsix`).
2. In Gluon, open **Developer API** and choose **Create key**.
3. In VS Code, run **Gluon: Set API Key** and paste the `sk-gluon-…` key. It's checked with your server, then kept in VS Code's secure storage.
4. If your server isn't on `http://localhost:3000`, set **gluon.baseUrl** in Settings.

Open the panel with the gluon icon in the activity bar, or press `Ctrl+Alt+O` (`Cmd+Alt+O` on a Mac).

## Using it

- **Ask or instruct.** Type in the box. The file you have open and its selection are sent along; they show as a chip above the box, and **×** removes it.
- **Add more to a message** with the **+** button, or:
  - `@` in the box, or **Add File to Gluon Chat** in the Explorer / editor-tab menu: whole files;
  - `Ctrl+Alt+L` (`Cmd+Alt+L`): the editor's selection, or the terminal's when the terminal has focus (also in the terminal's right-click menu);
  - paste or drop an image into the box (PNG, JPEG, GIF, WebP; up to 5);
  - **+ → Problems**: the errors and warnings of the open file.
- **Slash commands.** Type `/` for the list: `/new`, `/history`, `/retry`, `/mode ask|edits|auto`, `/model`, `/add`, `/export`, `/rules`, `/credit`, `/help`.
- **While it works.** `Esc` or the stop button stops the answer. A message you send meanwhile waits and goes when the answer ends. `↑` in an empty box brings back your last message.
- **Review edits.** Each edit opens as a diff, with the file as it is on the left and Gluon's version on the right. Accept or reject it in the chat card, or with the ✓ and ✗ buttons in the diff's title bar. Accepted edits go through the editor, so `Ctrl+Z` works.
- **After an answer.** Under it you see:
  - the model, the tokens and what the answer cost ("on your key" when your own API key paid);
  - the files it changed: click one to see a diff of how it was before and how it is now;
  - **Copy answer**, **Ask again**, and **Undo these changes**, which puts every file back the way it was before that answer.
- **Code blocks** in answers have **Insert**, which puts the code at the cursor in the editor (replacing the selection), and **Copy**.
- **History.** The clock button in the panel's title bar, or `/history`, lists this project's past chats. Open one to read it and carry on where it left off; the bin deletes it. **Export Chat as Markdown** is in the panel's **…** menu.
- **Commands.** Each command asks first. Its output streams into the chat while it runs, with a timer; the **Gluon Code** Output panel has everything. Commands get no input, so one that asks a question fails at once instead of hanging. They time out after 5 minutes unless the agent asks for longer (up to 30).
- **Running your app: servers, watchers, Docker.** Things that keep running, like `npm run dev`, `docker compose up` or a test watcher, start as **background processes**:
  - The agent can start one, wait for a line such as "listening on", call the app (for example with `curl`), read the logs, type into it, and stop it when it's done.
  - Each process gets its own terminal tab with its output; closing the tab or pressing `Ctrl+C` in it stops the process.
  - A bar above the box lists what's running, with **Output** and **Stop** buttons, and the status bar shows how many.
  - They keep running across new chats, and stop when VS Code closes or you change the project folder.
  - At most 6 run at a time. Starting one asks first, like any command.
  - Docker commands work if Docker is installed on your machine.
- **Shell.** Commands run in `cmd.exe` on Windows and `sh` elsewhere. Set **gluon.shell** to `powershell` or `bash` (Git Bash on Windows) to change it.
- **Modes**, at the top of the panel or by clicking the status-bar item (it spins while Gluon works):

  | Mode | Edits | Commands |
  |---|---|---|
  | Ask | ask first | ask first |
  | Edits | run without asking | ask first |
  | Auto | run without asking | run without asking |

  In every mode, `deny` rules in `.gluon/settings.json` still block commands.
- **Model or agent.** Use the picker. It lists **Auto** (a model picked for each message), the app's models, models on your own keys, and your Gluon agents. Changing it starts a new conversation.
- **Credit.** When an answer stops because your plan isn't active or your credit has run out, the message has a **Plan & credit** button that opens that page in Gluon. If the app isn't served from your server's address, set **gluon.appUrl**.
- **From the editor.** Right-click and choose **Gluon → Explain This / Fix This / Write Tests for This**. On a red or yellow squiggle, the light bulb offers **Fix with Gluon**.
- **Commit messages.** In Source Control, the ✨ button writes a commit message for the staged changes (or for all changes when nothing is staged), using the model in the picker.
- **Problems.** The agent can read VS Code's Problems list (type and lint errors) to find what's broken and to check its own fixes.
- **Several folders.** In a multi-folder workspace, the folder name at the top of the panel (or **Gluon: Choose Project Folder**) picks the folder Gluon works on.

## Safety

- In a folder you haven't trusted (Workspace Trust), Gluon can only read and search. It can't edit files or run commands.
- Paths are limited to the open folder, including through links.
- A file with unsaved changes isn't edited. Gluon asks you to save it first, so your own changes are never overwritten.
- Project rules go in `.gluon/settings.json`:

  ```json
  { "allow": ["npm test", "npm run *"], "deny": ["git push*"], "autoEdit": false }
  ```

  **/rules** (or **Edit Project Rules** in the panel's **…** menu) opens this file, and creates it with an example if there isn't one.
  Project instructions go in `GLUON.md` (or `AGENTS.md`) at the root of the folder.

## Build

```bash
cd sdk/vscode
npm install
npm run build        # bundles dist/extension.js and dist/webview.js
npm run package      # makes gluon-code-<version>.vsix
code --install-extension gluon-code-0.2.0.vsix
```

To develop it, open `sdk/vscode` in VS Code, run `npm run watch`, and press `F5`. The agent core is in `sdk/typescript/src/code/session.ts`, shared with the terminal CLI.
