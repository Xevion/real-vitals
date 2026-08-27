import { build } from "esbuild";

// Shell 42 loads extension.js/prefs.js through the legacy `imports.*` loader,
// which evaluates each file as a classic (non-module) script and only
// captures top-level `var`/`function` bindings — never `import`/`export`.
// bundle:true inlines dbus.ts/sparkline.ts so no import/export syntax survives
// in the output, and format:'cjs' (unlike 'iife') never wraps the file in a
// closure, so the entry points' top-level init/enable/disable stay visible.
await build({
	entryPoints: ["src/extension.ts", "src/prefs.ts"],
	outdir: "dist",
	bundle: true,
	treeShaking: false,
	format: "cjs",
	platform: "neutral",
	target: "firefox78",
});

await Bun.write("dist/metadata.json", Bun.file("metadata.json"));
await Bun.write("dist/stylesheet.css", Bun.file("stylesheet.css"));

const icons = [...new Bun.Glob("*.svg").scanSync("icons")];
for (const icon of icons) {
	await Bun.write(`dist/icons/${icon}`, Bun.file(`icons/${icon}`));
}

console.log(`built dist/extension.js, dist/prefs.js, dist/metadata.json, dist/stylesheet.css, ${icons.length} icons`);
