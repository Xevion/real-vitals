const { St, GObject } = imports.gi;

const TRACK_ALPHA = 0.16;
const PEAK_ALPHA = 0.55;
const PEAK_DECAY = 0.97;
const AMBER_AT = 0.6;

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

/**
 * Vertical level meter filling bottom-to-top, with a decaying peak-hold tick
 * so a glance shows both the instantaneous value and its recent range.
 */
export const LevelBar: any = GObject.registerClass(
	class LevelBar extends St.DrawingArea {
		private _fraction = 0;
		private _peak = 0;

		setFraction(fraction: number): void {
			this._fraction = Math.min(1, Math.max(0, fraction));
			this._peak = Math.max(this._peak * PEAK_DECAY, this._fraction);
			this.queue_repaint();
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
