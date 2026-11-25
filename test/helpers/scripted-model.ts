import type { GenerateOptions, ModelClient, ModelRequest, ModelResponse } from "../../src/model/types.ts";

export type ModelStep = (request: ModelRequest, options: GenerateOptions) => ModelResponse | Promise<ModelResponse>;

export class ScriptedModel implements ModelClient {
	readonly requests: ModelRequest[] = [];
	private readonly steps: ModelStep[];

	constructor(steps: readonly ModelStep[]) {
		this.steps = [...steps];
	}

	async generate(request: ModelRequest, options: GenerateOptions = {}): Promise<ModelResponse> {
		this.requests.push(structuredClone(request));
		const step = this.steps.shift();
		if (!step) throw new Error("脚本模型收到预期之外的请求");
		return step(request, options);
	}
}
