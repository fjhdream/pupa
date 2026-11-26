import type { IncomingMessage, ServerResponse } from "node:http";
import type { Socket } from "node:net";
import type { ProxyOptions } from "vite";

const eventStream = (message: IncomingMessage) => {
	const type = message.headers["content-type"];
	const value = Array.isArray(type) ? type.join(";") : type;
	return value?.includes("text/event-stream") === true;
};

const responseOf = (res: ServerResponse | Socket) =>
	"writeHead" in res ? res : undefined;

const finish = (res: ServerResponse) => {
	if (res.headersSent && !res.writableEnded) res.end();
};

export const devApiProxy = (target: string): ProxyOptions => ({
	target,
	configure(proxy) {
		proxy.on("error", (_error, _req, res) => {
			const response = responseOf(res);
			if (response !== undefined) finish(response);
		});
		proxy.on("proxyRes", (proxyRes, _req, res) => {
			if (!eventStream(proxyRes)) return;
			queueMicrotask(() => {
				if (res.writableEnded) return;
				if (!res.headersSent) res.flushHeaders();
				res.socket?.uncork();
			});
			const end = () => finish(res);
			proxyRes.on("close", end);
			proxyRes.on("error", end);
		});
	},
});
