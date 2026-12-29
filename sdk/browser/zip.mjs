// dist/ → owlbot-browser-<version>.zip, for the Chrome Web Store and Edge Add-ons.
import { execSync } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
const { version } = JSON.parse(readFileSync("static/manifest.json", "utf8"));
const out = `owlbot-browser-${version}.zip`;
rmSync(out, { force: true });
if (process.platform === "win32") execSync(`powershell -NoProfile -Command "Compress-Archive -Path dist\\* -DestinationPath ${out}"`, { stdio: "inherit" });
else execSync(`cd dist && zip -qr ../${out} .`, { stdio: "inherit" });
console.log(`Packaged ${out}`);
