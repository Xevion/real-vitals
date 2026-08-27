import { LevelBar } from "./levelbar.ts";

const { St, Clutter, GLib, Gio } = imports.gi;
const Main = imports.ui.main;
const Me = imports.misc.extensionUtils.getCurrentExtension();

const ICON_SIZE = 15;
const BAR_WIDTH = 5;
const BAR_HEIGHT = 15;
const HOVER_DELAY_MS = 320;
const TOOLTIP_GAP = 4;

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
	private current: string;

	constructor(styleClass: string, text = "") {
		this.actor = new St.Label({ text, style_class: styleClass, y_align: Clutter.ActorAlign.CENTER });
		this.current = text;
	}

	set(text: string): void {
		if (text === this.current) return;
		this.current = text;
		this.actor.set_text(text);
	}
}

/** Single floating label reused by every panel group, parented to the Shell's UI group. */
export class Tooltip {
	private readonly label: any;
	private timeoutId = 0;

	constructor() {
		this.label = new St.Label({ style_class: "real-vitals-tooltip", visible: false });
		Main.layoutManager.uiGroup.add_child(this.label);
	}

	scheduleFor(actor: any, provider: () => string): void {
		this.cancelPending();
		this.timeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, HOVER_DELAY_MS, () => {
			this.timeoutId = 0;
			this.showFor(actor, provider());
			return GLib.SOURCE_REMOVE;
		});
	}

	hide(): void {
		this.cancelPending();
		this.label.hide();
	}

	destroy(): void {
		this.cancelPending();
		this.label.destroy();
	}

	private cancelPending(): void {
		if (this.timeoutId) {
			GLib.source_remove(this.timeoutId);
			this.timeoutId = 0;
		}
	}

	private showFor(actor: any, text: string): void {
		this.label.set_text(text);
		this.label.show();

		const [anchorX, anchorY] = actor.get_transformed_position();
		const [anchorWidth, anchorHeight] = actor.get_transformed_size();
		const [, width] = this.label.get_preferred_width(-1);
		const maxX = Math.max(0, Main.layoutManager.primaryMonitor.width - width);
		this.label.set_position(
			Math.round(Math.min(maxX, Math.max(0, anchorX + anchorWidth / 2 - width / 2))),
			Math.round(anchorY + anchorHeight + TOOLTIP_GAP),
		);
	}
}

/** One icon-led cluster in the panel, hoverable for a detail tooltip. */
export class PanelGroup {
	readonly actor: any;
	private hoverId = 0;

	constructor(iconName: string) {
		this.actor = new St.BoxLayout({
			vertical: false,
			style_class: "real-vitals-group",
			y_align: Clutter.ActorAlign.CENTER,
			reactive: true,
			track_hover: true,
		});
		this.actor.add_child(loadIcon(iconName));
	}

	addTag(text: string): ValueLabel {
		return this.append(new ValueLabel("real-vitals-tag", text));
	}

	addPercent(): ValueLabel {
		return this.append(new ValueLabel("real-vitals-percent"));
	}

	addValue(): ValueLabel {
		return this.append(new ValueLabel("real-vitals-value"));
	}

	/** Direction-coloured arrow followed by its own fixed-width reading. */
	addRate(direction: "down" | "up"): ValueLabel {
		this.append(new ValueLabel(`real-vitals-arrow-${direction}`, direction === "down" ? "↓" : "↑"));
		return this.append(new ValueLabel("real-vitals-value"));
	}

	addBar(): any {
		const bar = new LevelBar({ width: BAR_WIDTH, height: BAR_HEIGHT, y_align: Clutter.ActorAlign.CENTER });
		this.actor.add_child(bar);
		return bar;
	}

	attachTooltip(tooltip: Tooltip, provider: () => string): void {
		this.hoverId = this.actor.connect("notify::hover", () => {
			if (this.actor.hover) {
				tooltip.scheduleFor(this.actor, provider);
			} else {
				tooltip.hide();
			}
		});
	}

	destroy(): void {
		if (this.hoverId) this.actor.disconnect(this.hoverId);
		this.actor.destroy();
	}

	private append(label: ValueLabel): ValueLabel {
		this.actor.add_child(label.actor);
		return label;
	}
}
