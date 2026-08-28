import { beforeEach } from "vitest";
import { installGjs, resetGjs } from "./harness/gjs.ts";

// The extension's modules destructure `imports.gi` at import time, so the
// globals have to exist before any test file's imports are evaluated.
installGjs();

beforeEach(() => {
	resetGjs();
});
