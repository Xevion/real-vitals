/** Every cairo call the extension's drawing code makes. */
const METHODS = [
	"setSourceRGBA",
	"setLineWidth",
	"setDash",
	"paint",
	"fill",
	"stroke",
	"rectangle",
	"newSubPath",
	"arc",
	"closePath",
	"moveTo",
	"lineTo",
	"selectFontFace",
	"setFontSize",
	"showText",
	"$dispose",
] as const;

export interface CairoOp {
	name: string;
	args: any[];
}

/**
 * Stand-in for a cairo context that records rather than rasterises. Drawing code
 * is then testable by its geometry: where the axis landed, what got labelled.
 */
export class RecordingContext {
	readonly ops: CairoOp[] = [];

	constructor() {
		for (const name of METHODS) {
			(this as any)[name] = (...args: any[]) => {
				this.ops.push({ name, args });
			};
		}
	}

	calls(name: string): CairoOp[] {
		return this.ops.filter((op) => op.name === name);
	}

	/** Text passed to `showText`, in draw order. */
	texts(): string[] {
		return this.calls("showText").map((op) => String(op.args[0]));
	}

	/** Colour of the first `fill` preceded by a source with this alpha. */
	colorWithAlpha(alpha: number): number[] | null {
		const op = this.calls("setSourceRGBA").find((call) => call.args[3] === alpha);
		return op ? op.args.slice(0, 3) : null;
	}
}
