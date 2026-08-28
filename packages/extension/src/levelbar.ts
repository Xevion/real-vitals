const { St, GObject } = imports.gi;

const TRACK_ALPHA = 0.16;
const PEAK_ALPHA = 0.55;
const PEAK_HALF_LIFE_MS = 1400;
const AMBER_AT = 0.6;

/** Movement finer than this cannot show on a bar this small, so it skips the repaint. */
const REPAINT_STEP = 1 / 128;

function lerp(a: number, b: number, t: number): number {
	return a + (b - a) * t;
}

/** Load colour ramp: green below 60%, then amber, then red at full. */
function loadColor(fraction: number): [number, number, number] {
	if (fraction < AMBER_AT) {
		const t = fraction / AMBER_AT;
		return [lerp(0.35, 0.95, t), lerp(0.78, 0.77, t), lerp(0.45, 0.25, t)];
	}
	const t = (fraction - AMBER_AT) / (1 - AMBER_AT);
	return [lerp(0.95, 0.93, t), lerp(0.77, 0.33, t), lerp(0.25, 0.28, t)];
}

function steps(fraction: number): number {
	return Math.round(fraction / REPAINT_STEP);
}

/**
 * Vertical level meter filling bottom-to-top, with a decaying peak-hold tick
 * showing the recent range. Peak decay and repainting both run off the display
 * frame, so the hold falls at a fixed rate and a resting bar costs nothing.
 */
export const LevelBar: any = GObject.registerClass(
	class LevelBar extends St.DrawingArea {
		private _fraction = 0;
		private _peak = 0;

		/** Returns whether the bar still has movement left to draw. */
		setFraction(fraction: number, dtMs: number): boolean {
			const next = Math.min(1, Math.max(0, fraction));
			const peak = Math.max(this._peak * 2 ** (-dtMs / PEAK_HALF_LIFE_MS), next);
			const unchanged = steps(next) === steps(this._fraction) && steps(peak) === steps(this._peak);

			this._fraction = next;
			this._peak = peak;
			if (!unchanged) this.queue_repaint();
			return !unchanged || peak - next > REPAINT_STEP;
		}

		vfunc_repaint(): void {
			const cr: any = (this as any).get_context();
			const [width, height] = (this as any).get_surface_size();

			cr.setSourceRGBA(1, 1, 1, TRACK_ALPHA);
			cr.rectangle(0, 0, width, height);
			cr.fill();

			const filled = Math.round(height * this._fraction);
			if (filled > 0) {
				const [r, g, b] = loadColor(this._fraction);
				cr.setSourceRGBA(r, g, b, 0.95);
				cr.rectangle(0, height - filled, width, filled);
				cr.fill();
			}

			const peakY = Math.min(height - 1, Math.round(height * (1 - this._peak)));
			cr.setSourceRGBA(1, 1, 1, PEAK_ALPHA);
			cr.rectangle(0, peakY, width, 1);
			cr.fill();

			cr.$dispose();
		}
	},
);
