import type { AppError } from "../shared/errors.ts";
import type { ConfigEnvironment, ResolvedConfig } from "./defaults.ts";

/** F0 entry point only: configuration reading and validation are deferred. */
export function loadConfig(_env: ConfigEnvironment, _configPath?: string): Promise<ResolvedConfig> {
	return Promise.reject({
		code: "config_not_implemented",
		message: "配置读取与校验尚未实现",
		retryable: false,
		details: null,
	} satisfies AppError);
}
