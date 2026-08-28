import { connectVitalsProxy, snapshot } from "./dbus.ts";

const { Adw, Gtk } = imports.gi;

const CONFIG_PATH = "~/.config/real-vitals/config.toml";

function init(): void {}

function fillPreferencesWindow(window: InstanceType<typeof Adw.PreferencesWindow>): void {
	const page = new Adw.PreferencesPage({ title: "real-vitals" });
	window.add(page);

	const configGroup = new Adw.PreferencesGroup({
		title: "Configuration",
		description: `Edit ${CONFIG_PATH} directly, then reload here or via the daemon's ReloadConfig D-Bus method.`,
	});
	page.add(configGroup);

	const reloadRow = new Adw.ActionRow({ title: "Reload config" });
	const reloadButton = new Gtk.Button({
		label: "Reload",
		valign: 3 /* Gtk.Align.CENTER */,
	});
	reloadRow.add_suffix(reloadButton);
	configGroup.add(reloadRow);

	const statusGroup = new Adw.PreferencesGroup({ title: "Daemon status" });
	page.add(statusGroup);
	const statusRow = new Adw.ActionRow({ title: "Connecting…" });
	statusGroup.add(statusRow);

	connectVitalsProxy()
		.then((proxy) => {
			statusRow.set_title("Connected");
			const cpu = snapshot(proxy).cpuPercent;
			statusRow.set_subtitle(cpu === null ? "No reading yet" : `CPU ${cpu.toFixed(0)}%`);

			reloadButton.connect("clicked", () => {
				proxy.ReloadConfigRemote((_result, error) => {
					reloadRow.set_subtitle(error ? `Failed: ${error}` : "Reloaded");
				});
			});
		})
		.catch((error: Error) => {
			statusRow.set_title("Not running");
			statusRow.set_subtitle(String(error));
			reloadButton.set_sensitive(false);
		});
}

// Shell 42's legacy `imports.*` loader calls these by name on the file's own
// top-level scope, invisible to TypeScript's unused-locals analysis.
void init;
void fillPreferencesWindow;
