import type { SectionView, SeriesSpec } from "./model.ts";
import type { SeriesStore } from "./series.ts";
import { type PlotSeries, Sparkline } from "./sparkline.ts";
import { DARK_PLOT, isDarkSurface, LIGHT_PLOT, makeIcon, ReadingRow, StatGrid } from "./widgets.ts";

const { St, Clutter, GLib } = imports.gi;
const PopupMenu = imports.ui.popupMenu;

const OVERVIEW_ID = "overview";
const ROW_SPARK_WIDTH = 96;
const ROW_SPARK_HEIGHT = 20;
const DETAIL_SPARK_WIDTH = 336;
const DETAIL_SPARK_HEIGHT = 64;

interface LiveGraph {
	sparkline: any;
	view: SectionView;
}

interface OverviewRow {
	id: string;
	summary: ReadingRow;
}

interface DetailView {
	id: string;
	summary: ReadingRow;
	grid: StatGrid;
}

/**
 * The dropdown. Opens on the component the pointer was over, or on the overview
 * when it was not over any one of them, and can be navigated between the two.
 */
export class VitalsMenu {
	private readonly menu: any;
	private readonly body: any;
	private readonly chipBox: any;
	private readonly chips = new Map<string, any>();
	private views: SectionView[] = [];
	private selected = OVERVIEW_ID;
	private overviewRows: OverviewRow[] = [];
	private detail: DetailView | null = null;
	private graphs: LiveGraph[] = [];
	private dark = true;
	private pendingSelect = 0;

	constructor(
		menu: any,
		private readonly store: SeriesStore,
	) {
		this.menu = menu;

		const chipItem = new PopupMenu.PopupBaseMenuItem({ reactive: false, can_focus: false });
		this.chipBox = new St.BoxLayout({ vertical: false, style_class: "real-vitals-chips", x_expand: true });
		chipItem.add_child(this.chipBox);
		menu.addMenuItem(chipItem);

		const bodyItem = new PopupMenu.PopupBaseMenuItem({ reactive: false, can_focus: false });
		this.body = new St.BoxLayout({ vertical: true, style_class: "real-vitals-body", x_expand: true });
		bodyItem.add_child(this.body);
		menu.addMenuItem(bodyItem);
	}

	/** Rebuilds for a fresh open, focused on `focusId` (null means the overview). */
	present(views: SectionView[], focusId: string | null): void {
		this.views = views;
		this.applyTheme();
		this.syncChips();
		this.select(focusId && views.some((view) => view.id === focusId) ? focusId : OVERVIEW_ID);
	}

	/** Updates readings and graph data in place, without rebuilding actors. */
	refresh(views: SectionView[]): void {
		this.views = views;

		for (const graph of this.graphs) {
			const view = views.find((candidate) => candidate.id === graph.view.id) ?? graph.view;
			graph.view = view;
			graph.sparkline.setSeries(this.plotsFor(view), view.windowSecs, view.zeroBased, view.axis ?? null);
		}

		if (this.selected === OVERVIEW_ID) {
			for (const row of this.overviewRows) {
				const view = views.find((candidate) => candidate.id === row.id);
				if (view) row.summary.update(view.summary);
			}
			return;
		}

		const view = views.find((candidate) => candidate.id === this.selected);
		if (!view || !this.detail) return;
		this.detail.summary.update(view.summary);
		this.detail.grid.update(view.rows);
	}

	destroy(): void {
		if (this.pendingSelect) {
			GLib.source_remove(this.pendingSelect);
			this.pendingSelect = 0;
		}
	}

	/** The popup keeps the Shell theme's surface, so the accents follow it. */
	private applyTheme(): void {
		this.dark = isDarkSurface(this.menu.box ?? this.body);
		const actor = this.menu.actor;
		if (!actor) return;
		actor.remove_style_class_name(this.dark ? "real-vitals-light" : "real-vitals-dark");
		actor.add_style_class_name(this.dark ? "real-vitals-dark" : "real-vitals-light");
	}

	private plotsFor(view: SectionView): PlotSeries[] {
		const palette = this.dark ? DARK_PLOT : LIGHT_PLOT;
		return view.series.map((spec: SeriesSpec): PlotSeries => {
			if (spec.seed) this.store.seed(spec.id, view.windowSecs, spec.seed);
			return { points: this.store.get(spec.id)?.points() ?? [], rgb: palette[spec.tone], side: spec.side };
		});
	}

	private makeGraph(view: SectionView, width: number, height: number): any {
		const sparkline = new Sparkline({ y_align: Clutter.ActorAlign.CENTER });
		sparkline.setFixedSize(width, height);
		sparkline.setTheme(this.dark);
		sparkline.setSeries(this.plotsFor(view), view.windowSecs, view.zeroBased, view.axis ?? null);
		this.graphs.push({ sparkline, view });
		return sparkline;
	}

	/** A key for a graph carrying more than one line, so its colours mean something. */
	private makeLegend(view: SectionView): any | null {
		if (view.series.length < 2) return null;
		const legend = new St.BoxLayout({ vertical: false, style_class: "real-vitals-legend" });
		for (const spec of view.series) {
			const entry = new St.Label({
				text: spec.label,
				style_class: `real-vitals-legend-key real-vitals-tone-${spec.tone}`,
			});
			legend.add_child(entry);
		}
		return legend;
	}

	private syncChips(): void {
		const wanted = [OVERVIEW_ID, ...this.views.map((view) => view.id)];
		const current = [...this.chips.keys()];
		if (wanted.length === current.length && wanted.every((id, i) => id === current[i])) return;

		this.chipBox.destroy_all_children();
		this.chips.clear();
		this.addChip(OVERVIEW_ID, "Overview");
		for (const view of this.views) {
			this.addChip(view.id, view.title);
		}
	}

	private addChip(id: string, label: string): void {
		const chip = new St.Button({ label, style_class: "real-vitals-chip", can_focus: true });
		chip.connect("clicked", () => this.selectLater(id));
		this.chipBox.add_child(chip);
		this.chips.set(id, chip);
	}

	/**
	 * Switching views destroys the actors in the body, which is fatal when the
	 * request came from a click on one of them. Let the emission finish first.
	 */
	private selectLater(id: string): void {
		if (this.pendingSelect) GLib.source_remove(this.pendingSelect);
		this.pendingSelect = GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
			this.pendingSelect = 0;
			this.select(id);
			return GLib.SOURCE_REMOVE;
		});
	}

	private select(id: string): void {
		this.selected = id;
		for (const [chipId, chip] of this.chips) {
			const active = chipId === id;
			if (active) {
				chip.add_style_class_name("real-vitals-chip-active");
			} else {
				chip.remove_style_class_name("real-vitals-chip-active");
			}
		}

		this.graphs = [];
		this.overviewRows = [];
		this.detail = null;
		this.body.destroy_all_children();

		if (id === OVERVIEW_ID) {
			this.buildOverview();
		} else {
			this.buildDetail(id);
		}
	}

	private buildOverview(): void {
		for (const view of this.views) {
			const row = new St.Button({ style_class: "real-vitals-row", can_focus: true, x_expand: true });
			const line = new St.BoxLayout({ vertical: false, x_expand: true });

			const title = new St.Label({
				text: view.title,
				style_class: "real-vitals-row-title",
				y_align: Clutter.ActorAlign.CENTER,
			});
			const summary = new ReadingRow("real-vitals-row-summary");
			summary.update(view.summary);

			line.add_child(makeIcon(view.icon, 16));
			line.add_child(title);
			line.add_child(new St.Widget({ x_expand: true }));
			line.add_child(summary.actor);
			line.add_child(this.makeGraph(view, ROW_SPARK_WIDTH, ROW_SPARK_HEIGHT));
			row.add_child(line);
			row.connect("clicked", () => this.selectLater(view.id));
			this.body.add_child(row);

			this.overviewRows.push({ id: view.id, summary });
		}
	}

	private buildDetail(id: string): void {
		const view = this.views.find((candidate) => candidate.id === id);
		if (!view) return;

		const header = new St.BoxLayout({ vertical: false, style_class: "real-vitals-detail-header", x_expand: true });
		header.add_child(makeIcon(view.icon, 20));
		header.add_child(
			new St.Label({ text: view.title, style_class: "real-vitals-detail-title", y_align: Clutter.ActorAlign.CENTER }),
		);
		header.add_child(new St.Widget({ x_expand: true }));
		const summary = new ReadingRow("real-vitals-detail-summary");
		summary.update(view.summary);
		header.add_child(summary.actor);
		this.body.add_child(header);

		this.body.add_child(this.makeGraph(view, DETAIL_SPARK_WIDTH, DETAIL_SPARK_HEIGHT));
		const legend = this.makeLegend(view);
		if (legend) this.body.add_child(legend);

		const grid = new StatGrid("real-vitals-detail-grid");
		grid.update(view.rows);
		this.body.add_child(grid.actor);

		this.detail = { id, summary, grid };
	}
}
