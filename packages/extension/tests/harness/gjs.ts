import { RecordingContext } from "./cairo.ts";

interface Source {
	id: number;
	intervalMs: number;
	dueUs: number;
	callback: () => boolean;
}

/**
 * The GLib main loop as a hand-cranked clock. Timeouts fire only from
 * `advance`, so anything driven by a source is deterministic.
 */
export class FakeClock {
	/**
	 * Notified, in milliseconds, whenever loop time moves. Wall-clock readers
	 * (`Date.now`, and so every dwell) must move with it or the two disagree.
	 */
	onTime: ((deltaMs: number) => void) | null = null;

	private us = 0;
	private nextId = 1;
	private readonly sources = new Map<number, Source>();

	get monotonicUs(): number {
		return this.us;
	}

	/** Interval of every live source, in scheduling order. */
	get intervals(): number[] {
		return [...this.sources.values()].map((source) => source.intervalMs);
	}

	get sourceCount(): number {
		return this.sources.size;
	}

	add(intervalMs: number, callback: () => boolean): number {
		const id = this.nextId++;
		this.sources.set(id, { id, intervalMs, dueUs: this.us + intervalMs * 1000, callback });
		return id;
	}

	remove(id: number): void {
		this.sources.delete(id);
	}

	/** Runs every source that comes due within `ms`, in due order. */
	advance(ms: number): void {
		const target = this.us + ms * 1000;
		for (let guard = 0; guard < 10_000; guard += 1) {
			const due = [...this.sources.values()]
				.filter((source) => source.dueUs <= target)
				.sort((a, b) => a.dueUs - b.dueUs)[0];
			if (!due) {
				this.moveTo(target);
				return;
			}
			this.moveTo(Math.max(this.us, due.dueUs));
			if (due.callback()) {
				due.dueUs = this.us + due.intervalMs * 1000;
			} else {
				this.sources.delete(due.id);
			}
		}
		throw new Error("fake clock did not settle; a source is rescheduling itself indefinitely");
	}

	/** Moves monotonic time on without dispatching, as a stalled main loop would. */
	jump(ms: number): void {
		this.moveTo(this.us + ms * 1000);
	}

	private moveTo(us: number): void {
		const delta = us - this.us;
		this.us = us;
		if (delta > 0) this.onTime?.(delta / 1000);
	}

	reset(): void {
		this.us = 0;
		this.nextId = 1;
		this.sources.clear();
	}
}

export interface ThemeColor {
	red: number;
	green: number;
	blue: number;
	alpha: number;
}

/**
 * A Clutter actor reduced to what the extension actually touches: a child list,
 * style classes, text, and signals. Geometry is settable so layout-dependent
 * code (tooltip placement, panel hit-testing) can be driven from a test.
 */
export class FakeActor {
	readonly children: FakeActor[] = [];
	readonly styleClasses = new Set<string>();
	parent: FakeActor | null = null;
	text = "";
	style = "";
	gicon: unknown = null;
	visible = true;
	destroyed = false;
	mapped = false;
	hover = false;
	/** Counts writes that reached the actor, so skipped relayouts are observable. */
	textWrites = 0;
	repaints = 0;
	relayouts = 0;
	position: [number, number] = [0, 0];
	transformedSize: [number, number] = [0, 0];
	preferredWidth = 0;
	themeColor: ThemeColor | null = null;
	themeNodeThrows = false;

	private readonly handlers = new Map<number, { signal: string; callback: (...args: any[]) => void }>();
	private nextHandlerId = 1;

	constructor(readonly props: Record<string, any> = {}) {
		if (typeof props.text === "string") this.text = props.text;
		if (typeof props.label === "string") this.text = props.label;
		if (props.visible === false) this.visible = false;
		if (props.gicon) this.gicon = props.gicon;
		for (const name of String(props.style_class ?? "").split(" ")) {
			if (name) this.styleClasses.add(name);
		}
	}

	add_child(child: FakeActor): void {
		child.parent = this;
		this.children.push(child);
	}

	remove_child(child: FakeActor): void {
		const index = this.children.indexOf(child);
		if (index >= 0) this.children.splice(index, 1);
		child.parent = null;
	}

	destroy_all_children(): void {
		for (const child of [...this.children]) {
			child.destroy();
		}
	}

	destroy(): void {
		this.destroy_all_children();
		this.parent?.remove_child(this);
		this.destroyed = true;
	}

	set_text(text: string): void {
		this.text = text;
		this.textWrites += 1;
	}

	get_text(): string {
		return this.text;
	}

	set_style(style: string): void {
		this.style = style;
	}

	set_gicon(gicon: unknown): void {
		this.gicon = gicon;
	}

	add_style_class_name(name: string): void {
		this.styleClasses.add(name);
	}

	remove_style_class_name(name: string): void {
		this.styleClasses.delete(name);
	}

	has_style_class_name(name: string): boolean {
		return this.styleClasses.has(name);
	}

	show(): void {
		this.visible = true;
	}

	hide(): void {
		this.visible = false;
	}

	set_position(x: number, y: number): void {
		this.position = [x, y];
	}

	get_transformed_position(): [number, number] {
		return this.position;
	}

	get_transformed_size(): [number, number] {
		return this.transformedSize;
	}

	get_preferred_width(_forHeight: number): [number, number] {
		return [this.preferredWidth, this.preferredWidth];
	}

	get_n_children(): number {
		return this.children.length;
	}

	get_theme_node(): { get_background_color(): ThemeColor | null } {
		if (this.themeNodeThrows) throw new Error("no theme node");
		return { get_background_color: () => this.themeColor };
	}

	connect(signal: string, callback: (...args: any[]) => void): number {
		const id = this.nextHandlerId++;
		this.handlers.set(id, { signal, callback });
		return id;
	}

	disconnect(id: number): void {
		this.handlers.delete(id);
	}

	get handlerCount(): number {
		return this.handlers.size;
	}

	emit(signal: string, ...args: any[]): void {
		for (const handler of [...this.handlers.values()]) {
			if (handler.signal === signal) handler.callback(this, ...args);
		}
	}

	/** Every actor beneath this one, depth first. */
	descendants(): FakeActor[] {
		return this.children.flatMap((child) => [child, ...child.descendants()]);
	}

	/** Rendered text of every descendant carrying a style class. */
	textsOf(styleClass: string): string[] {
		return this.descendants()
			.filter((actor) => actor.styleClasses.has(styleClass))
			.map((actor) => actor.text);
	}
}

export class FakeDrawingArea extends FakeActor {
	surfaceSize: [number, number] = [0, 0];
	lastContext: RecordingContext | null = null;

	get_context(): RecordingContext {
		const context = new RecordingContext();
		this.lastContext = context;
		return context;
	}

	get_surface_size(): [number, number] {
		return this.surfaceSize;
	}

	queue_repaint(): void {
		this.repaints += 1;
	}

	queue_relayout(): void {
		this.relayouts += 1;
	}

	vfunc_map(): void {
		this.mapped = true;
	}

	vfunc_unmap(): void {
		this.mapped = false;
	}

	/** Paints into a fresh recording context and hands it back for assertions. */
	paintOnce(): RecordingContext {
		(this as any).vfunc_repaint();
		if (!this.lastContext) throw new Error("repaint never asked for a context");
		return this.lastContext;
	}
}

/** A popup menu: an actor that also collects items and knows whether it is open. */
export class FakeMenu extends FakeActor {
	readonly box = new FakeActor();
	readonly actor = new FakeActor();
	readonly items: FakeActor[] = [];
	isOpen = false;

	addMenuItem(item: FakeActor): void {
		this.items.push(item);
	}

	/** The chip strip and the body, which are the first child of each item. */
	get chipBox(): FakeActor | undefined {
		return this.items[0]?.children[0];
	}

	get body(): FakeActor | undefined {
		return this.items[1]?.children[0];
	}

	open(): void {
		this.isOpen = true;
		this.emit("open-state-changed", true);
	}

	close(): void {
		this.isOpen = false;
		this.emit("open-state-changed", false);
	}
}

export class FakeTimeline {
	repeatCount = 0;
	running = false;
	disposed = false;
	private frame: (() => void) | null = null;

	set_repeat_count(count: number): void {
		this.repeatCount = count;
	}

	connect(signal: string, callback: () => void): number {
		if (signal === "new-frame") this.frame = callback;
		return 1;
	}

	start(): void {
		this.running = true;
	}

	stop(): void {
		this.running = false;
	}

	run_dispose(): void {
		this.disposed = true;
	}

	tick(): void {
		this.frame?.();
	}
}

export interface ProxyRequest {
	name: string;
	path: string;
	callback: (proxy: unknown, error: Error | null) => void;
}

export interface Harness {
	clock: FakeClock;
	/** Every `new ProxyWrapper(...)`, so a test decides when the daemon answers. */
	proxyRequests: ProxyRequest[];
	timelines: FakeTimeline[];
	logs: string[];
	errors: { error: unknown; message?: string }[];
	uiGroup: FakeActor;
	leftBox: FakeActor;
	statusArea: { name: string; actor: FakeActor; position: number }[];
	monitorWidth: number;
	pointer: [number, number, number];
}

export const harness: Harness = {
	clock: new FakeClock(),
	proxyRequests: [],
	timelines: [],
	logs: [],
	errors: [],
	uiGroup: new FakeActor(),
	leftBox: new FakeActor(),
	statusArea: [],
	monitorWidth: 1920,
	pointer: [0, 0, 0],
};

const St = {
	Label: class extends FakeActor {},
	Icon: class extends FakeActor {},
	BoxLayout: class extends FakeActor {},
	Button: class extends FakeActor {},
	Widget: class extends FakeActor {},
	Bin: class extends FakeActor {},
	DrawingArea: FakeDrawingArea,
};

const GLib = {
	PRIORITY_DEFAULT: 0,
	SOURCE_CONTINUE: true,
	SOURCE_REMOVE: false,
	get_monotonic_time: () => harness.clock.monotonicUs,
	timeout_add: (_priority: number, intervalMs: number, callback: () => boolean) =>
		harness.clock.add(intervalMs, callback),
	idle_add: (_priority: number, callback: () => boolean) => harness.clock.add(0, callback),
	source_remove: (id: number) => harness.clock.remove(id),
	build_filenamev: (parts: string[]) => parts.join("/"),
};

const Clutter = {
	ActorAlign: { FILL: 0, START: 1, CENTER: 2, END: 3 },
	Timeline: {
		new_for_actor: () => {
			const timeline = new FakeTimeline();
			harness.timelines.push(timeline);
			return timeline;
		},
	},
};

const Gio = {
	icon_new_for_string: (path: string) => ({ path }),
	DBus: { session: { id: "session" } },
	DBusProxy: {
		makeProxyWrapper: () =>
			function ProxyWrapper(
				this: unknown,
				_bus: unknown,
				name: string,
				path: string,
				callback: (proxy: unknown, error: Error | null) => void,
			) {
				harness.proxyRequests.push({ name, path, callback });
			},
	},
};

const gjs = {
	gi: { St, GLib, Clutter, Gio, GObject: { registerClass: (cls: unknown) => cls } },
	misc: {
		extensionUtils: {
			getCurrentExtension: () => ({
				uuid: "real-vitals@xevion.dev",
				path: "/extensions/real-vitals",
				dir: { get_path: () => "/extensions/real-vitals" },
				metadata: {},
			}),
			getSettings: () => ({}),
		},
	},
	ui: {
		main: {
			layoutManager: {
				get uiGroup() {
					return harness.uiGroup;
				},
				get primaryMonitor() {
					return { width: harness.monitorWidth, height: 1080 };
				},
			},
			panel: {
				get _leftBox() {
					return harness.leftBox;
				},
				addToStatusArea: (name: string, actor: FakeActor, position: number) => {
					harness.statusArea.push({ name, actor, position });
				},
			},
		},
		panelMenu: {
			Button: class extends FakeActor {
				readonly menu = new FakeMenu();
			},
		},
		popupMenu: { PopupBaseMenuItem: class extends FakeActor {} },
	},
};

/** Installs the GJS globals the extension's modules read at import time. */
export function installGjs(): void {
	const target = globalThis as any;
	target.imports = gjs;
	target.log = (message: string) => harness.logs.push(message);
	target.logError = (error: unknown, message?: string) => harness.errors.push({ error, message });
	target._ = (text: string) => text;
	target.global = { ...(target.global ?? {}), get_pointer: () => harness.pointer };
}

/** Clears per-test state without replacing anything a module captured on import. */
export function resetGjs(): void {
	harness.clock.reset();
	harness.proxyRequests.length = 0;
	harness.timelines.length = 0;
	harness.logs.length = 0;
	harness.errors.length = 0;
	harness.statusArea.length = 0;
	harness.uiGroup = new FakeActor();
	harness.leftBox = new FakeActor();
	harness.monitorWidth = 1920;
	harness.pointer = [0, 0, 0];
}
