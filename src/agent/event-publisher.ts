import type { AgentEvent, EventSink } from "../shared/events.ts";
import type { Clock, RunResult } from "../shared/runs.ts";

type EventInput<Event extends AgentEvent = AgentEvent> = Event extends AgentEvent
	? Pick<Event, "type" | "payload">
	: never;

export interface EventObserverFailure {
	readonly sessionId: string;
	readonly runId: string;
	readonly seq: number;
	readonly type: AgentEvent["type"];
	readonly cause: unknown;
}

interface EventPublisherOptions {
	readonly sessionId: string;
	readonly runId: string;
	readonly clock: Pick<Clock, "nowIso">;
	readonly sink: EventSink;
	readonly onObserverError?: (failure: EventObserverFailure) => void | Promise<void>;
	readonly observerTimeoutMs?: number;
}

const DEFAULT_OBSERVER_TIMEOUT_MS = 1000;

function warnObserverError({ sessionId, runId, seq, type, cause }: EventObserverFailure): void {
	const message = cause instanceof Error ? cause.message : String(cause);
	process.emitWarning(`事件观察者失败 (${sessionId}/${runId} #${seq} ${type})：${message}`, {
		code: "FISHCODE_EVENT_OBSERVER",
	});
}

export class EventPublisher {
	private readonly options: EventPublisherOptions;
	private readonly observerTimeoutMs: number;
	private readonly onObserverError: NonNullable<EventPublisherOptions["onObserverError"]>;
	private delivery: Promise<void> = Promise.resolve();
	private seq = 0;
	private closed = false;

	constructor(options: EventPublisherOptions) {
		this.options = options;
		this.observerTimeoutMs = options.observerTimeoutMs ?? DEFAULT_OBSERVER_TIMEOUT_MS;
		this.onObserverError = options.onObserverError ?? warnObserverError;
	}

	readonly publish = (event: Exclude<EventInput, { type: "run_end" }>): void => {
		if (!this.closed) this.enqueue(event);
	};

	finish(result: RunResult): void {
		if (this.closed) return;
		this.closed = true;
		this.enqueue({ type: "run_end", payload: { result } });
	}

	drain(): Promise<void> {
		return this.delivery;
	}

	private enqueue(body: EventInput): void {
		const { sessionId, runId, clock } = this.options;
		// 同步复制负载并分配序号，观察者拿到的快照与运行状态分离。
		const event = structuredClone({ ...body, sessionId, runId, seq: ++this.seq, timestamp: clock.nowIso() });
		this.delivery = this.delivery.then(() => this.deliver(event));
	}

	private async deliver(event: AgentEvent): Promise<void> {
		const { sessionId, runId, seq, type } = event;
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			// 超时只限制观察者的等待，避免挂起事件挡住后续投递。
			const deadline = new Promise<never>((_resolve, reject) => {
				timer = setTimeout(() => reject(new Error("事件观察者等待超时")), this.observerTimeoutMs);
				timer.unref();
			});
			await Promise.race([this.options.sink.publish(event), deadline]);
		} catch (cause) {
			try {
				const diagnostic = this.onObserverError({ sessionId, runId, seq, type, cause });
				void Promise.resolve(diagnostic).catch(() => {});
			} catch {
				// 诊断回调失败时仍继续投递其余事件。
			}
		} finally {
			clearTimeout(timer);
		}
	}
}
