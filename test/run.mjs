import commonjs from "@rollup/plugin-commonjs";
import nodeResolve from "@rollup/plugin-node-resolve";
import typescript from "@rollup/plugin-typescript";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { rollup } from "rollup";

const testDir = path.resolve("test");
const outDir = path.resolve("node_modules/.cache/test");
fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(outDir, { recursive: true });

const testFiles = fs
	.readdirSync(testDir)
	.filter((f) => f.endsWith(".test.ts"))
	.sort();

const outFiles = [];
for (const file of testFiles) {
	const outFile = path.join(outDir, file.replace(/\.ts$/, ".mjs"));
	const bundle = await rollup({
		input: path.join(testDir, file),
		external: [/^node:/, "@elgato/streamdeck", "@elgato/utils"],
		plugins: [
			typescript({ tsconfig: "./tsconfig.json" }),
			nodeResolve({ browser: false, exportConditions: ["node"], preferBuiltins: true }),
			commonjs(),
		],
	});
	await bundle.write({ file: outFile, format: "esm" });
	await bundle.close();
	outFiles.push(outFile);
}

const result = spawnSync(process.execPath, ["--test", ...outFiles], { stdio: "inherit", cwd: outDir });
process.exit(result.status ?? 1);
