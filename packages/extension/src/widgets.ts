import { type Reading, type SectionView, type StatRow, type Tone, W_NATURAL } from "./model.ts";
import { DWELL_MS, SLACK, StickyText } from "./quantize.ts";
import type { Rgb } from "./sparkline.ts";

const { St, Clutter, GLib, Gio } = imports.gi;
const Main = imports.ui.main;
const Me = imports.misc.extensionUtils.getCurrentExtension();

const HOVER_DELAY_MS = 320;
const TOOLTIP_GAP = 4;
const LABEL_MIN_WIDTH = 118;

/**
 * Plot colours per surface. The light set is not the dark set darkened — a hue
 * that reads well against near-black goes muddy against white — so each is
 * picked for its own background at roughly 4.5:1 against it.
 */
export const DARK_PLOT: Record<Tone, Rgb> = {
	neutral: [0.42, 0.68, 0.98],
	down: [0.49, 0.77, 0.65],
	up: [0.88, 0.63, 0.37],
};

export const LIGHT_PLOT: Record<Tone, Rgb> = {
	neutral: [0.145, 0.388, 0.922],
	down: [0.016, 0.471, 0.341],
	up: [0.706, 0.325, 0.035],
};

export function iconGicon(name: string): any {
	return Gio.icon_new_for_string(GLib.build_filenamev([Me.path, "icons", `${name}.svg`]));
}

export function makeIcon(name: string, size: number, styleClass = "real-vitals-icon"): any {
	return new St.Icon({
		gicon: iconGicon(name),
		icon_size: size,
		style_class: styleClass,
		y_align: Clutter.ActorAlign.CENTER,
	});
}

/**
 * Luminance of an actor's resolved background. Returns true when nothing has
 * painted yet, since an unstyled Shell surface is dark by default.
 */
export function isDarkSurface(actor: any): boolean {
	try {
		const color = actor.get_theme_node().get_background_color();
		if (!color || color.alpha < 60) return true;
		return 0.299 * color.red + 0.587 * color.green + 0.114 * color.blue < 128;
	} catch (_error) {
		return true;
	}
}

/** One reading's label, plus the sticky state a live value renders through. */
interface Cell {
	label: any;
	sticky: StickyText | null;
	current: string;
}

/** Geometry and quantizer per cell, so sticky state never outlives its formatting. */
function shapeOf(readings: Reading[]): string {
	return readings
		.map((reading) => {
			const kind = reading.readout.kind === "value" ? reading.readout.quantizer.id : "text";
			return `${reading.glyph ?? ""}:${reading.tone ?? ""}:${reading.width}:${kind}`;
		})
		.join("|");
}

/** A row of readings, each pinned to its own fixed-width right-aligned column. */
export class ReadingRow {
	readonly actor: any;
	private cells: Cell[] = [];
	private shape = "";

	constructor(styleClass = "real-vitals-readings") {
		this.actor = new St.BoxLayout({ vertical: false, style_class: styleClass, y_align: Clutter.ActorAlign.CENTER });
	}

	update(readings: Reading[]): void {
		const shape = shapeOf(readings);
		if (shape !== this.shape) {
			this.rebuild(readings, shape);
			return;
		}
		readings.forEach((reading, i) => {
			const cell = this.cells[i];
			if (cell) write(cell, reading);
		});
	}

	private rebuild(readings: Reading[], shape: string): void {
		this.actor.destroy_all_children();
		this.shape = shape;
		this.cells = readings.map((reading) => {
			if (reading.glyph) {
				this.actor.add_child(
					new St.Label({
						text: reading.glyph,
						style_class: `real-vitals-glyph real-vitals-tone-${reading.tone ?? "neutral"}`,
						y_align: Clutter.ActorAlign.CENTER,
					}),
				);
			}
			const label = new St.Label({
				style_class: "real-vitals-reading",
				y_align: Clutter.ActorAlign.CENTER,
				x_align: Clutter.ActorAlign.END,
			});
			if (reading.width !== W_NATURAL) label.set_style(`min-width: ${reading.width}px;`);
			this.actor.add_child(label);

			const sticky =
				reading.readout.kind === "value" ? new StickyText(reading.readout.quantizer, SLACK, DWELL_MS) : null;
			const cell: Cell = { label, sticky, current: "" };
			write(cell, reading);
			return cell;
		});
	}
}

function write(cell: Cell, reading: Reading): void {
	const next =
		reading.readout.kind === "text" ? reading.readout.text : (cell.sticky?.text(reading.readout.value) ?? "");
	if (next === cell.current) return;
	cell.current = next;
	cell.label.set_text(next);
}

/**
 * Label/readings table. A fixed label column plus fixed reading columns is what
 * actually keeps values aligned down the table and stops a changing number from
 * resizing anything around it.
 */
export class StatGrid {
	readonly actor: any;
	private labels: string[] = [];
	private rowReadings: ReadingRow[] = [];

	constructor(styleClass = "real-vitals-grid") {
		this.actor = new St.BoxLayout({ vertical: true, style_class: styleClass, x_expand: true });
	}

	update(rows: StatRow[]): void {
		const labels = rows.map((row) => row.label);
		if (labels.length !== this.labels.length || labels.some((label, i) => label !== this.labels[i])) {
			this.rebuild(rows, labels);
			return;
		}
		rows.forEach((row, i) => {
			this.rowReadings[i]?.update(row.readings);
		});
	}

	private rebuild(rows: StatRow[], labels: string[]): void {
		this.actor.destroy_all_children();
		this.labels = labels;
		this.rowReadings = rows.map((row) => {
			const line = new St.BoxLayout({ vertical: false, x_expand: true, style_class: "real-vitals-grid-row" });
			const key = new St.Label({
				text: row.label,
				style_class: "real-vitals-grid-key",
				x_expand: true,
				y_align: Clutter.ActorAlign.CENTER,
			});
			key.set_style(`min-width: ${LABEL_MIN_WIDTH}px;`);

			const readings = new ReadingRow();
			readings.update(row.readings);

			line.add_child(key);
			line.add_child(readings.actor);
			this.actor.add_child(line);
			return readings;
		});
	}
}

/** Single floating panel reused by every panel group, live while the pointer rests. */
export class Tooltip {
	private readonly box: any;
	private readonly icon: any;
	private readonly title: any;
	private readonly summary = new ReadingRow("real-vitals-tooltip-summary");
	private readonly grid = new StatGrid("real-vitals-tooltip-grid");
	private provider: (() => SectionView) | null = null;
	private anchor: any = null;
	private timeoutId = 0;
	private shown = false;

	/** `onShown` lets the owner bring a resting display clock back up to speed. */
	constructor(private readonly onShown: () => void = () => {}) {
		this.box = new St.BoxLayout({
			vertical: true,
			style_class: "real-vitals-tooltip real-vitals-dark",
			visible: false,
		});

		const header = new St.BoxLayout({ vertical: false, style_class: "real-vitals-tooltip-header", x_expand: true });
		this.icon = new St.Icon({ icon_size: 16, style_class: "real-vitals-icon", y_align: Clutter.ActorAlign.CENTER });
		this.title = new St.Label({
			style_class: "real-vitals-tooltip-title",
			x_expand: true,
			y_align: Clutter.ActorAlign.CENTER,
		});
		header.add_child(this.icon);
		header.add_child(this.title);
		header.add_child(this.summary.actor);

		this.box.add_child(header);
		this.box.add_child(this.grid.actor);
		Main.layoutManager.uiGroup.add_child(this.box);
	}

	get visible(): boolean {
		return this.shown;
	}

	scheduleFor(anchor: any, provider: () => SectionView): void {
		this.cancelPending();
		this.anchor = anchor;
		this.provider = provider;
		this.timeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, HOVER_DELAY_MS, () => {
			this.timeoutId = 0;
			this.show();
			return GLib.SOURCE_REMOVE;
		});
	}

	/** Re-renders from the live provider; a no-op while hidden. */
	refresh(): void {
		if (!this.shown || !this.provider) return;
		this.render(this.provider());
	}

	hide(): void {
		this.cancelPending();
		this.shown = false;
		this.provider = null;
		this.anchor = null;
		this.box.hide();
	}

	destroy(): void {
		this.cancelPending();
		this.box.destroy();
	}

	private cancelPending(): void {
		if (this.timeoutId) {
			GLib.source_remove(this.timeoutId);
			this.timeoutId = 0;
		}
	}

	private show(): void {
		if (!this.provider || !this.anchor) return;
		this.render(this.provider());
		this.box.show();
		this.shown = true;
		this.reposition();
		this.onShown();
	}

	private render(view: SectionView): void {
		this.icon.set_gicon(iconGicon(view.icon));
		this.title.set_text(view.title);
		this.summary.update(view.summary);
		this.grid.update(view.rows);
	}

	private reposition(): void {
		const [anchorX, anchorY] = this.anchor.get_transformed_position();
		const [anchorWidth, anchorHeight] = this.anchor.get_transformed_size();
		const [, width] = this.box.get_preferred_width(-1);
		const maxX = Math.max(0, Main.layoutManager.primaryMonitor.width - width - 4);
		this.box.set_position(
			Math.round(Math.min(maxX, Math.max(4, anchorX + anchorWidth / 2 - width / 2))),
			Math.round(anchorY + anchorHeight + TOOLTIP_GAP),
		);
	}
}
