// Copies gluon-code's file and command tools from the SDK into the server
// (coding tasks from chat run the same tools). The SDK is the source: edit
// there, then run `npm run sync:code-tools`. tests/code_tasks checks the copies match.
const fs = require("fs");
const path = require("path");
const from = path.join(__dirname, "..", "sdk", "typescript", "src", "code");
const to = path.join(__dirname, "..", "src", "core", "code_tasks", "shared");
fs.mkdirSync(to, { recursive: true });
for (const f of ["tools.ts", "diff.ts", "permissions.ts", "processes.ts"]) {
    fs.copyFileSync(path.join(from, f), path.join(to, f));
    console.log(`copied ${f}`);
}
