/**
 * Shell 42 uses the legacy `imports.*` module system, not ESM `gi://` imports,
 * and no current @girs package covers that shape well (checked: @girs/gnome-shell's
 * pre-45 line is experimental and shaped for a different loading style). These are
 * deliberately loose `any`-typed shims for the GJS interop boundary only — our own
 * code (dbus.ts, sparkline.ts) stays fully strict.
 */

interface ExtensionMeta {
	uuid: string;
	path: string;
	dir: { get_path(): string };
	metadata: Record<string, unknown>;
}

declare const imports: {
	gi: Record<string, any>;
	misc: {
		extensionUtils: {
			getCurrentExtension(): ExtensionMeta;
			getSettings(schema?: string): any;
			// biome-ignore lint/suspicious/noExplicitAny: legacy GJS sibling-file loader
			[key: string]: any;
		};
	};
	ui: {
		main: any;
		panelMenu: any;
		popupMenu: any;
		// biome-ignore lint/suspicious/noExplicitAny: legacy GJS namespace
		[key: string]: any;
	};
	// biome-ignore lint/suspicious/noExplicitAny: legacy GJS import root
	[key: string]: any;
};

declare const global: any;

declare function log(message: string): void;
declare function logError(error: unknown, message?: string): void;
declare function _(text: string): string;
