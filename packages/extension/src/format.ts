const UNITS = ["B", "K", "M", "G", "T", "P"];

/** Compact byte magnitude padded to a constant 5 columns, e.g. "12.3G", "  999K". */
export function formatBytes(bytes: number): string {
	let value = Math.max(0, bytes);
	let unit = 0;
	while (value >= 1024 && unit < UNITS.length - 1) {
		value /= 1024;
		unit += 1;
	}
	const digits = unit > 0 && value < 100 ? 1 : 0;
	return `${value.toFixed(digits)}${UNITS[unit] ?? "B"}`.padStart(5, " ");
}

/** Percentage padded to a constant 4 columns, e.g. "  7%", "100%". */
export function formatPercent(value: number): string {
	const clamped = Math.min(100, Math.max(0, value));
	return `${Math.round(clamped).toString().padStart(3, " ")}%`;
}

/** Trailing path segment of a mount point, or "/" for the root filesystem. */
export function shortMountName(mount: string): string {
	if (mount === "/") return "/";
	const segments = mount.split("/").filter(Boolean);
	return segments[segments.length - 1] ?? mount;
}
