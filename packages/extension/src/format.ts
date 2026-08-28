const UNITS = ["B", "K", "M", "G", "T", "P"];
const LONG_UNITS = ["B", "KiB", "MiB", "GiB", "TiB", "PiB"];

function scale(bytes: number): [number, number] {
	let value = Math.max(0, bytes);
	let unit = 0;
	while (value >= 1024 && unit < UNITS.length - 1) {
		value /= 1024;
		unit += 1;
	}
	return [value, unit];
}

/** Compact byte magnitude padded to a constant 5 columns, e.g. "12.3G", "  999K". */
export function formatBytes(bytes: number): string {
	const [value, unit] = scale(bytes);
	const digits = unit > 0 && value < 100 ? 1 : 0;
	return `${value.toFixed(digits)}${UNITS[unit] ?? "B"}`.padStart(5, " ");
}

/** Unpadded byte magnitude for prose, e.g. "12.3 GiB". */
export function formatBytesLong(bytes: number): string {
	const [value, unit] = scale(bytes);
	return `${value.toFixed(unit > 0 ? 1 : 0)} ${LONG_UNITS[unit] ?? "B"}`;
}

/** Byte rate for prose, e.g. "12.3 MiB/s". */
export function formatRate(bytesPerSecond: number): string {
	return `${formatBytesLong(bytesPerSecond)}/s`;
}

/** Percentage padded to a constant 4 columns, e.g. "  7%", "100%". */
export function formatPercent(value: number): string {
	const clamped = Math.min(100, Math.max(0, value));
	return `${Math.round(clamped).toString().padStart(3, " ")}%`;
}
