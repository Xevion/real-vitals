import { LevelBar } from "./levelbar.ts";
import type { SectionView } from "./model.ts";
import { DWELL_MS, PANEL_BYTES, PANEL_PERCENT, type Quantizer, SLACK, StickyText } from "./quantize.ts";
import { makeIcon, type Tooltip } from "./widgets.ts";

const { St, Clutter } = imports.gi;

const ICON_SIZE = 15;
const BAR_WIDTH = 5;
const BAR_HEIGHT = 15;

/** St.Label that skips the relayout when the rendered text is unchanged. */
export class TextLabel {
	readonly actor: any;
	private current: string;

	constructor(styleClass: string, text = "") {
		this.actor = new St.Label({ text, style_class: styleClass, y_align: Clutter.ActorAlign.CENTER });
		this.current = text;
	}

	/** What is on screen right now, so another surface can repeat it verbatim. */
	get text(): string {
		return this.current;
	}

	set(text: string): void {
		if (text === this.current) return;
		this.current = text;
		this.actor.set_text(text);
	}
}

/**
 * A live numeric reading: the quantizer decides what it looks like, the sticky
 * wrapper decides when it may change.
 */
export class ValueLabel {
	private readonly label: TextLabel;
	private readonly sticky: StickyText;

	constructor(styleClass: string, quantizer: Quantizer) {
		this.label = new TextLabel(styleClass);
		this.sticky = new StickyText(quantizer, SLACK, DWELL_MS);
	}

	get actor(): any {
		return this.label.actor;
	}

	/** The rendered reading, for a summary that has to agree with the panel exactly. */
	get text(): string {
		return this.label.text;
	}

	/** Literal text, for placeholders such as the offline reading. */
	set(text: string): void {
		this.label.set(text);
	}

	setValue(value: number): void {
		this.label.set(this.sticky.text(value));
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

	addTag(text: string): TextLabel {
		const label = new TextLabel("real-vitals-tag", text);
		this.actor.add_child(label.actor);
		return label;
	}

	addPercent(): ValueLabel {
		return this.append(new ValueLabel("real-vitals-percent", PANEL_PERCENT));
	}

	addValue(): ValueLabel {
		return this.append(new ValueLabel("real-vitals-value", PANEL_BYTES));
	}

	/** Direction-coloured arrow followed by its own fixed-width reading. */
	addRate(direction: "down" | "up"): ValueLabel {
		const arrow = new TextLabel(`real-vitals-arrow-${direction}`, direction === "down" ? "↓" : "↑");
		this.actor.add_child(arrow.actor);
		return this.append(new ValueLabel("real-vitals-value", PANEL_BYTES));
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
