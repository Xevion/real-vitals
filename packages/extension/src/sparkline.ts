const { St, GObject } = imports.gi;

const PADDING = 2;

export const Sparkline: any = GObject.registerClass(
	class Sparkline extends St.DrawingArea {
		private _values: number[] = [];

		setValues(values: number[]) {
			this._values = values;
			this.queue_repaint();
		}

		vfunc_repaint(): void {
			const cr: any = (this as any).get_context();
			const [width, height] = (this as any).get_surface_size();
			const values = this._values;

			cr.setSourceRGBA(1, 1, 1, 0);
			cr.paint();

			if (values.length < 2) {
				cr.$dispose();
				return;
			}

			const min = Math.min(...values);
			const max = Math.max(...values);
			const range = max - min || 1;
			const usableWidth = width - PADDING * 2;
			const usableHeight = height - PADDING * 2;
			const step = usableWidth / (values.length - 1);

			const pointAt = (index: number, value: number): [number, number] => {
				const x = PADDING + index * step;
				const normalized = (value - min) / range;
				const y = PADDING + usableHeight - normalized * usableHeight;
				return [x, y];
			};

			cr.setSourceRGBA(0.4, 0.7, 1.0, 0.9);
			cr.setLineWidth(1.5);
			values.forEach((value, index) => {
				const [x, y] = pointAt(index, value);
				if (index === 0) {
					cr.moveTo(x, y);
				} else {
					cr.lineTo(x, y);
				}
			});
			cr.stroke();
			cr.$dispose();
		}
	},
);
