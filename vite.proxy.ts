import type { ProxyOptions } from "vite";

export const devApiProxy = (target: string): ProxyOptions => ({
	target,
});
