import commonjs from "@rollup/plugin-commonjs";
import nodeResolve from "@rollup/plugin-node-resolve";
import terser from "@rollup/plugin-terser";
import typescript from "@rollup/plugin-typescript";
import fs from "node:fs";
import path from "node:path";
import url from "node:url";

const isWatching = !!process.env.ROLLUP_WATCH;
const sdPlugin = "dev.s2m.magpie-quota-sd.sdPlugin";

/** Root folder of the npm package a bundled module belongs to, if any. */
function packageRoot(id) {
	const parts = id.replace(/^\0/, "").replace(/\?.*$/, "").split(/[\\/]/);
	const at = parts.lastIndexOf("node_modules");
	if (at < 0) return undefined;
	return parts.slice(0, at + (parts[at + 1]?.startsWith("@") ? 3 : 2)).join(path.sep);
}

/** Minifying drops the licence comments, so the notices of every bundled package ship beside the code. */
const thirdPartyNotices = {
	name: "third-party-notices",
	generateBundle(_, bundle) {
		const roots = new Set();
		for (const chunk of Object.values(bundle)) {
			if (chunk.type !== "chunk") continue;
			for (const [id, m] of Object.entries(chunk.modules)) if (m.renderedLength > 0 && packageRoot(id)) roots.add(packageRoot(id));
		}
		const sections = [...roots]
			.map((root) => {
				const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
				const file = fs.readdirSync(root).find((f) => /^(licen[cs]e|copying)(\.|$)/i.test(f));
				const text = file ? fs.readFileSync(path.join(root, file), "utf8").trim() : `License: ${pkg.license}`;
				return { name: pkg.name, body: `${pkg.name}@${pkg.version} (${pkg.license})\n\n${text}` };
			})
			.sort((a, b) => a.name.localeCompare(b.name))
			.map((s) => s.body);
		sections.push(
			"ui/sdpi-components.js: sdpi-components v4 (MIT), Copyright Corsair Memory Inc. and other contributors,\nwhich includes Lit (BSD-3-Clause), Copyright 2019 Google LLC. Their notices are kept at the top of that file.",
		);
		const rule = `\n\n${"-".repeat(72)}\n\n`;
		this.emitFile({
			type: "asset",
			fileName: "THIRD_PARTY_NOTICES.txt",
			source: `This plugin includes the following third-party software.${rule}${sections.join(rule)}\n`,
		});
	},
};

/** @type {import("rollup").RollupOptions} */
export default {
	input: "src/plugin.ts",
	onwarn(warning, warn) {
		const inDeps = (warning.id ?? warning.ids?.[0] ?? "").includes("node_modules");
		if (inDeps && (warning.code === "INVALID_ANNOTATION" || warning.code === "CIRCULAR_DEPENDENCY")) return;
		warn(warning);
	},
	output: {
		file: `${sdPlugin}/bin/plugin.js`,
		sourcemap: isWatching,
		sourcemapPathTransform: (relativeSourcePath, sourcemapPath) =>
			url.pathToFileURL(path.resolve(path.dirname(sourcemapPath), relativeSourcePath)).href,
	},
	plugins: [
		{
			name: "watch-externals",
			buildStart() {
				this.addWatchFile(`${sdPlugin}/manifest.json`);
			},
		},
		typescript({ mapRoot: isWatching ? "./" : undefined }),
		nodeResolve({ browser: false, exportConditions: ["node"], preferBuiltins: true }),
		commonjs(),
		!isWatching && terser(),
		thirdPartyNotices,
		{
			name: "emit-module-package-file",
			generateBundle() {
				this.emitFile({ fileName: "package.json", source: `{ "type": "module" }`, type: "asset" });
			},
		},
	],
};
