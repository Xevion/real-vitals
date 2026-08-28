import { beforeEach, vi } from "vitest";
import { harness, installGjs, resetGjs } from "./harness/gjs.ts";

// The extension's modules destructure `imports.gi` at import time, so the
// globals have to exist before any test file's imports are evaluated.
installGjs();

// One clock: driving the main loop carries wall-clock time with it, so the
// dwell a reading is held for elapses at the rate the display frames do.
harness.clock.onTime = (deltaMs) => {
	if (vi.isFakeTimers()) vi.setSystemTime(Date.now() + deltaMs);
};

beforeEach(() => {
	resetGjs();
});
