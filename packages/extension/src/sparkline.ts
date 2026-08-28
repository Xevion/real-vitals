import type { Sample } from "./series.ts";

const { St, GObject, Clutter } = imports.gi;

const PADDING = 2;
const CORNER = 4;
const MIN_SHARE = 0.22;

export type Rgb = [number, number, number];
export type Rgba = [number, number, number, number];

/** Slate rather than pure black: a neutral-grey wash reads dirty over white. */
const LIGHT_SURFACE: Rgba = [0.11, 0.15, 0.23, 0.055];
const LIGHT_AXIS: Rgba = [0.11, 0.15, 0.23, 0.16];
const DARK_SURFACE: Rgba = [1, 1, 1, 0.05];
const DARK_AXIS: Rgba = [1, 1, 1, 0.13];

/** A saturated trace needs a heavier wash to register on white than on black. */
const LIGHT_FILL_ALPHA = 0.18;
const DARK_FILL_ALPHA = 0.15;

function roundedRect(cr: any, x: number, y: number, width: number, height: number, radius: number): void {
	const r = Math.min(radius, width / 2, height / 2);
	cr.newSubPath();
	cr.arc(x + width - r, y + r, r, -Math.PI / 2, 0);
	cr.arc(x + width - r, y + height - r, r, 0, Math.PI / 2);
	cr.arc(x + r, y + height - r, r, Math.PI / 2, Math.PI);
	cr.arc(x + r, y + r, r, Math.PI, 1.5 * Math.PI);
	cr.closePath();
}

/** Which half of a split plot a series occupies, growing away from the divider. */
export type PlotSide = "top" | "bottom";

export interface PlotSeries {
	points: Sample[];
	rgb: Rgb;
	/** Set on every series of a mirrored plot; absent means a single full-height axis. */
	side?: PlotSide;
}

/** Per-plot vertical mapping, so each half of a split plot fills its own band. */
interface PlotLayout {
	plot: PlotSeries;
	yOf: (v: number) => number;
	baseY: number;
}

/**
 * Height the top half claims. Square-rooting the peaks gives the busier
 * direction the larger band without letting a burst flatten the quiet one, and
 * the floor keeps a near-idle half tall enough to still read as a line.
 */
function topShare(top: number, bottom: number): number {
	const a = Math.sqrt(Math.max(0, top));
	const b = Math.sqrt(Math.max(0, bottom));
	if (a + b === 0) return 0.5;
	return Math.min(1 - MIN_SHARE, Math.max(MIN_SHARE, a / (a + b)));
}

/**
 * Multi-series time plot. X is derived from each sample's timestamp rather than
 * its index, so the trace slides left continuously between samples instead of
 * jumping a whole column when a new one lands.
 */
export const Sparkline: any = GObject.registerClass(
	class Sparkline extends St.DrawingArea {
		/** Only series with enough points to draw; refreshed when the data changes. */
		private _plots: PlotSeries[] = [];
		private _windowMs = 60_000;
		private _zeroBased = true;
		private _fixedWidth = 80;
		private _fixedHeight = 20;
		private _surface: Rgba = DARK_SURFACE;
		private _axis: Rgba = DARK_AXIS;
		private _fillAlpha = DARK_FILL_ALPHA;
		private _timeline: any = null;

		setTheme(dark: boolean): void {
			this._surface = dark ? DARK_SURFACE : LIGHT_SURFACE;
			this._axis = dark ? DARK_AXIS : LIGHT_AXIS;
			this._fillAlpha = dark ? DARK_FILL_ALPHA : LIGHT_FILL_ALPHA;
			if ((this as any).mapped) (this as any).queue_repaint();
		}

		setFixedSize(width: number, height: number): void {
			this._fixedWidth = width;
			this._fixedHeight = height;
			(this as any).queue_relayout();
		}

		// St.DrawingArea reports a zero natural size, so an explicit request is
		// required; without one it is repainted before ever being allocated.
		vfunc_get_preferred_width(): [number, number] {
			return [this._fixedWidth, this._fixedWidth];
		}

		vfunc_get_preferred_height(): [number, number] {
			return [this._fixedHeight, this._fixedHeight];
		}

		setSeries(series: PlotSeries[], windowSecs: number, zeroBased: boolean): void {
			this._plots = series.filter((plot) => plot.points.length >= 2);
			this._windowMs = windowSecs * 1000;
			this._zeroBased = zeroBased;
			if ((this as any).mapped) (this as any).queue_repaint();
		}

		/** Drives a repaint every frame so the trace scrolls smoothly with the clock. */
		vfunc_map(): void {
			(St.DrawingArea.prototype as any).vfunc_map.call(this);
			if (this._timeline) return;
			this._timeline = Clutter.Timeline.new_for_actor(this, 1000);
			this._timeline.set_repeat_count(-1);
			this._timeline.connect("new-frame", () => (this as any).queue_repaint());
			this._timeline.start();
		}

		vfunc_unmap(): void {
			if (this._timeline) {
				this._timeline.stop();
				this._timeline.run_dispose();
				this._timeline = null;
			}
			(St.DrawingArea.prototype as any).vfunc_unmap.call(this);
		}

		/** One shared scale, so two lines on the same graph stay comparable. */
		private scale(): [number, number] {
			let min = this._zeroBased ? 0 : Number.POSITIVE_INFINITY;
			let max = Number.NEGATIVE_INFINITY;
			for (const plot of this._plots) {
				for (const point of plot.points) {
					if (point.v < min) min = point.v;
					if (point.v > max) max = point.v;
				}
			}
			return [min, max - min || 1];
		}

		private peak(side: PlotSide): number {
			let max = 0;
			for (const plot of this._plots) {
				if ((plot.side ?? "top") !== side) continue;
				for (const point of plot.points) {
					if (point.v > max) max = point.v;
				}
			}
			return max;
		}

		/**
		 * Places each plot against its baseline, and reports where the axis line
		 * belongs: the bottom edge normally, the divider when the plot is split.
		 */
		private layout(usableHeight: number): { entries: PlotLayout[]; axisY: number } {
			const bottom = PADDING + usableHeight;
			if (!this._plots.some((plot) => plot.side)) {
				const [min, range] = this.scale();
				const yOf = (v: number) => bottom - ((v - min) / range) * usableHeight;
				return { entries: this._plots.map((plot) => ({ plot, yOf, baseY: bottom })), axisY: bottom };
			}

			const topPeak = this.peak("top");
			const bottomPeak = this.peak("bottom");
			const topHeight = usableHeight * topShare(topPeak, bottomPeak);
			const bottomHeight = usableHeight - topHeight;
			const divider = PADDING + topHeight;

			const entries = this._plots.map((plot): PlotLayout => {
				const down = plot.side === "bottom";
				const height = down ? bottomHeight : topHeight;
				const peak = (down ? bottomPeak : topPeak) || 1;
				const yOf = (v: number) => (down ? divider + (v / peak) * height : divider - (v / peak) * height);
				return { plot, yOf, baseY: divider };
			});
			return { entries, axisY: divider };
		}

		/**
		 * Walks one plot's points. The value holds until the next sample, so the
		 * last one carries out to `rightX` rather than leaving a leading-edge gap.
		 */
		private trace(
			cr: any,
			plot: PlotSeries,
			xOf: (t: number) => number,
			yOf: (v: number) => number,
			rightX: number,
		): void {
			plot.points.forEach((point, index) => {
				const x = Math.max(PADDING, xOf(point.t));
				const y = yOf(point.v);
				if (index === 0) {
					cr.moveTo(x, y);
				} else {
					cr.lineTo(x, y);
				}
			});
			const last = plot.points[plot.points.length - 1];
			if (last) cr.lineTo(rightX, yOf(last.v));
		}

		vfunc_repaint(): void {
			const cr: any = (this as any).get_context();
			const [width, height] = (this as any).get_surface_size();

			cr.setSourceRGBA(1, 1, 1, 0);
			cr.paint();

			if (width <= 0 || height <= 0) {
				cr.$dispose();
				return;
			}

			roundedRect(cr, 0, 0, width, height, CORNER);
			cr.setSourceRGBA(...this._surface);
			cr.fill();

			const usableWidth = width - PADDING * 2;
			const usableHeight = height - PADDING * 2;
			const { entries, axisY } = this.layout(usableHeight);

			cr.setSourceRGBA(...this._axis);
			cr.setLineWidth(1);
			cr.moveTo(PADDING, Math.round(axisY) + 0.5);
			cr.lineTo(width - PADDING, Math.round(axisY) + 0.5);
			cr.stroke();

			if (entries.length === 0) {
				cr.$dispose();
				return;
			}

			const now = Date.now();
			const xOf = (t: number) => PADDING + usableWidth * (1 - Math.min(1, (now - t) / this._windowMs));
			const rightX = PADDING + usableWidth;

			for (const { plot, yOf, baseY } of entries) {
				const [r, g, b] = plot.rgb;
				this.trace(cr, plot, xOf, yOf, rightX);
				cr.lineTo(rightX, baseY);
				cr.lineTo(Math.max(PADDING, xOf(plot.points[0]?.t ?? now)), baseY);
				cr.closePath();
				cr.setSourceRGBA(r, g, b, this._fillAlpha);
				cr.fill();

				this.trace(cr, plot, xOf, yOf, rightX);
				cr.setSourceRGBA(r, g, b, 0.95);
				cr.setLineWidth(1.5);
				cr.stroke();
			}

			cr.$dispose();
		}
	},
);
