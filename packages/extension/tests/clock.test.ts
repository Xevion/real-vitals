import { describe, expect, it } from "vitest";
import { RenderClock } from "../src/clock.ts";
import { harness } from "./harness/gjs.ts";

const ACTIVE_MS = 62;
const IDLE_MS = 1000;

/** A frame that records the steps it was handed and reports whether it is moving. */
function recorder(moving: () => boolean) {
	const steps: number[] = [];
	return {
		steps,
		frame: (dtMs: number) => {
			steps.push(dtMs);
			return moving();
		},
	};
}

describe("RenderClock", () => {
	it("schedules nothing until it is woken", () => {
		const clock = new RenderClock();
		clock.add(() => true);

		expect(harness.clock.sourceCount).toBe(0);
	});

	it("runs at the active cadence once woken", () => {
		const clock = new RenderClock();
		const cpu = recorder(() => true);
		clock.add(cpu.frame);
		clock.wake();

		expect(harness.clock.intervals).toEqual([ACTIVE_MS]);
		harness.clock.advance(ACTIVE_MS * 3);
		expect(cpu.steps).toHaveLength(3);
		expect(cpu.steps[0]).toBeCloseTo(ACTIVE_MS, 6);
	});

	it("waking again does not stack a second source", () => {
		const clock = new RenderClock();
		clock.add(() => true);
		clock.wake();
		clock.wake();

		expect(harness.clock.sourceCount).toBe(1);
	});

	it("drops to the idle cadence once every frame reports itself settled", () => {
		const clock = new RenderClock();
		let moving = true;
		clock.add(() => moving);
		clock.wake();

		harness.clock.advance(ACTIVE_MS);
		expect(harness.clock.intervals).toEqual([ACTIVE_MS]);

		moving = false;
		harness.clock.advance(ACTIVE_MS);
		expect(harness.clock.intervals).toEqual([IDLE_MS]);
	});

	it("stays active while any one frame is still moving", () => {
		const clock = new RenderClock();
		clock.add(() => false);
		clock.add(() => true);
		clock.wake();

		harness.clock.advance(ACTIVE_MS * 2);
		expect(harness.clock.intervals).toEqual([ACTIVE_MS]);
	});

	it("comes back up to speed when a fresh sample wakes it", () => {
		const clock = new RenderClock();
		clock.add(() => false);
		clock.wake();
		harness.clock.advance(ACTIVE_MS);
		expect(harness.clock.intervals).toEqual([IDLE_MS]);

		clock.wake();
		expect(harness.clock.intervals).toEqual([ACTIVE_MS]);
	});

	it("eases in after a stall rather than handing a frame the whole gap", () => {
		const clock = new RenderClock();
		const cpu = recorder(() => true);
		clock.add(cpu.frame);
		clock.wake();

		harness.clock.jump(5_000);
		harness.clock.advance(0);

		expect(cpu.steps).toEqual([250]);
	});

	it("stops its source and forgets its frames on destroy", () => {
		const clock = new RenderClock();
		const cpu = recorder(() => true);
		clock.add(cpu.frame);
		clock.wake();
		clock.destroy();

		expect(harness.clock.sourceCount).toBe(0);
		harness.clock.advance(1_000);
		expect(cpu.steps).toHaveLength(0);
	});
});
