import { RealVitalsIndicator } from "./indicator.ts";

const { GLib } = imports.gi;

let indicator: RealVitalsIndicator | null = null;

function init(): void {}

function enable(): void {
	indicator = new RealVitalsIndicator();
	GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
		indicator?.attach();
		return GLib.SOURCE_REMOVE;
	});
}

function disable(): void {
	indicator?.destroy();
	indicator = null;
}

// Shell 42's legacy `imports.*` loader calls these by name on the file's own
// top-level scope, invisible to TypeScript's unused-locals analysis.
void init;
void enable;
void disable;
