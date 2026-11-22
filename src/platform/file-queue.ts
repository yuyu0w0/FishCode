export class FileQueue {
	private readonly tails = new Map<string, Promise<void>>();

	/** 传入工作区解析得到的绝对路径。快照读取和写入都应放在同一个操作中。 */
	async run<T>(path: string, operation: () => Promise<T>, signal?: AbortSignal): Promise<T> {
		signal?.throwIfAborted();
		const key = process.platform === "win32" ? path.toLowerCase() : path;
		const previous = this.tails.get(key);
		const result = (async () => {
			await previous;
			signal?.throwIfAborted();
			return operation();
		})();
		const tail = result.then(
			() => {},
			() => {},
		);
		this.tails.set(key, tail);
		try {
			return await result;
		} finally {
			if (this.tails.get(key) === tail) this.tails.delete(key);
		}
	}
}

export const fileQueue = new FileQueue();
