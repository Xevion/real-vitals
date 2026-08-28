import { asText, asValue, type Reading, type SectionView, W_BYTES, W_NATURAL } from "../../src/model.ts";
import { DETAIL_BYTES } from "../../src/quantize.ts";

/** A section with sensible defaults, so a test body only states what it cares about. */
export function sectionView(overrides: Partial<SectionView> = {}): SectionView {
	return {
		id: "cpu",
		title: "CPU",
		icon: "cpu-symbolic",
		summary: [{ readout: asText(" 42%"), width: W_NATURAL }],
		fraction: 0.42,
		rows: [{ label: "Busy", readings: [{ readout: asText(" 42%"), width: W_NATURAL }] }],
		series: [{ id: "cpu", label: "Busy", tone: "neutral" }],
		windowSecs: 60,
		zeroBased: true,
		...overrides,
	};
}

export function textReading(text: string, width = W_NATURAL): Reading {
	return { readout: asText(text), width };
}

export function valueReading(value: number, width = W_BYTES): Reading {
	return { readout: asValue(value, DETAIL_BYTES), width };
}
