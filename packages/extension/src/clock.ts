const { GLib } = imports.gi;

/** Display cadence while anything is still moving. */
const ACTIVE_MS = 62;
/** Idle cadence: nothing is moving, but a caller may still want to be asked. */
const IDLE_MS = 1000;
/** Longest step a frame is handed, so a resumed session eases in rather than jumping. */
const MAX_STEP_MS = 250;

export type Frame = (dtMs: number) => boolean;

/**
 * Fixed display clock, independent of when samples arrive.
 *
 * Painting on this beat rather than from the delivering D-Bus callback is what
 * makes readings look the same at five updates a second or twenty. The cadence
 * drops to a slow tick once every frame reports itself settled; `wake` restores
 * it.
 */
export class RenderClock {
	private readonly frames: Frame[] = [];
	private sourceId = 0;
	private intervalMs = 0;
	private lastTick = 0;

	add(frame: Frame): void {
		this.frames.push(frame);
	}

	/** Restores the active cadence. Call when a fresh sample lands. */
	wake(): void {
		this.reschedule(ACTIVE_MS);
	}

	destroy(): void {
		if (this.sourceId) GLib.source_remove(this.sourceId);
		this.sourceId = 0;
		this.frames.length = 0;
	}

	private reschedule(intervalMs: number): void {
		if (this.sourceId && this.intervalMs === intervalMs) return;
		if (this.sourceId) GLib.source_remove(this.sourceId);
		this.intervalMs = intervalMs;
		this.lastTick = GLib.get_monotonic_time();
		this.sourceId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, intervalMs, () => this.tick());
	}

	private tick(): boolean {
		const now = GLib.get_monotonic_time();
		const dtMs = Math.min(MAX_STEP_MS, (now - this.lastTick) / 1000);
		this.lastTick = now;

		let moving = false;
		for (const frame of this.frames) {
			if (frame(dtMs)) moving = true;
		}

		const wanted = moving ? ACTIVE_MS : IDLE_MS;
		if (wanted === this.intervalMs) return GLib.SOURCE_CONTINUE;

		// Clearing the id keeps `reschedule` off the source dispatching right now.
		this.sourceId = 0;
		this.reschedule(wanted);
		return GLib.SOURCE_REMOVE;
	}
}
