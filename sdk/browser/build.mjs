// Builds the extension into dist/ (load it with "Load unpacked").
import * as esbuild from "esbuild";
import { cpSync, mkdirSync } from "node:fs";

const watch = process.argv.includes("--watch");
const production = process.argv.includes("--production");
mkdirSync("dist", { recursive: true });
cpSync("static", "dist", { recursive: true });

const options = {
    entryPoints: { background: "src/background.ts", sidepanel: "src/sidepanel.ts", content: "src/content.ts" },
    outdir: "dist",
    bundle: true,
    format: "iife",
    target: "chrome116",
    platform: "browser",
    sourcemap: production ? false : "inline",
    minify: production,
    logLevel: "info",
};
if (watch) await (await esbuild.context(options)).watch();
else await esbuild.build(options);
