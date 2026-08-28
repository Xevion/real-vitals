import { LevelBar } from "./levelbar.ts";
import type { SectionView } from "./model.ts";
import { makeIcon, type Tooltip } from "./widgets.ts";

const { St, Clutter } = imports.gi;

const ICON_SIZE = 15;
const BAR_WIDTH = 5;
const BAR_HEIGHT = 15;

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

/** One icon-led cluster in the panel, hoverable for a detail tooltip. */
export class PanelGroup {
	readonly actor: any;
	readonly sectionId: string;
	private hoverId = 0;

	constructor(sectionId: string, iconName: string) {
		this.sectionId = sectionId;
		this.actor = new St.BoxLayout({
			vertical: false,
			style_class: "real-vitals-group",
			y_align: Clutter.ActorAlign.CENTER,
			reactive: true,
			track_hover: true,
		});
		this.actor.add_child(makeIcon(iconName, ICON_SIZE));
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

	attachTooltip(tooltip: Tooltip, provider: () => SectionView): void {
		this.hoverId = this.actor.connect("notify::hover", () => {
			if (this.actor.hover) {
				tooltip.scheduleFor(this.actor, provider);
			} else {
				tooltip.hide();
			}
		});
	}

	/** True when `x` falls inside this group's on-screen allocation. */
	containsX(x: number): boolean {
		const [left] = this.actor.get_transformed_position();
		const [width] = this.actor.get_transformed_size();
		return x >= left && x < left + width;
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
