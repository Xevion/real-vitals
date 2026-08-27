import { LevelBar } from "./levelbar.ts";

const { St, Clutter, GLib, Gio } = imports.gi;
const Me = imports.misc.extensionUtils.getCurrentExtension();

const ICON_SIZE = 13;
const BAR_WIDTH = 4;
const BAR_HEIGHT = 13;

function loadIcon(name: string): InstanceType<typeof St.Icon> {
	const path = GLib.build_filenamev([Me.path, "icons", `${name}.svg`]);
	return new St.Icon({
		gicon: Gio.icon_new_for_string(path),
		icon_size: ICON_SIZE,
		style_class: "real-vitals-icon",
		y_align: Clutter.ActorAlign.CENTER,
	});
}

/** St.Label that skips the relayout when the rendered text is unchanged. */
export class ValueLabel {
	readonly actor: any;
	private current = "";

	constructor(styleClass: string) {
		this.actor = new St.Label({
			text: "",
			style_class: styleClass,
			y_align: Clutter.ActorAlign.CENTER,
		});
	}

	set(text: string): void {
		if (text === this.current) return;
		this.current = text;
		this.actor.set_text(text);
	}
}

/** One icon-led cluster in the panel: [icon][optional meter][values]. */
export class PanelGroup {
	readonly actor: any;

	constructor(iconName: string) {
		this.actor = new St.BoxLayout({
			vertical: false,
			style_class: "real-vitals-group",
			y_align: Clutter.ActorAlign.CENTER,
		});
		this.actor.add_child(loadIcon(iconName));
	}

	addBar(): any {
		const bar = new LevelBar({
			width: BAR_WIDTH,
			height: BAR_HEIGHT,
			y_align: Clutter.ActorAlign.CENTER,
		});
		this.actor.add_child(bar);
		return bar;
	}

	addValue(): ValueLabel {
		const label = new ValueLabel("real-vitals-value");
		this.actor.add_child(label.actor);
		return label;
	}

	addRate(): ValueLabel {
		const label = new ValueLabel("real-vitals-rate");
		this.actor.add_child(label.actor);
		return label;
	}

	addTag(text: string): void {
		this.actor.add_child(
			new St.Label({
				text,
				style_class: "real-vitals-tag",
				y_align: Clutter.ActorAlign.CENTER,
			}),
		);
	}

	destroy(): void {
		this.actor.destroy();
	}
}
