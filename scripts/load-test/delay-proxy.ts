// node delay-proxy.ts <host> <port> <delay ms>
// Forwards TCP to host:port and holds every chunk for the delay, each way.
// It sends the port it listens on to its parent. A timer cannot wait less
// than a millisecond, so while chunks wait this process polls instead,
// which keeps one core busy.
import { connect, createServer, type Socket } from "node:net";
import { performance } from "node:perf_hooks";

const [host = "127.0.0.1", port = "5432", delay = "1"] = process.argv.slice(2);
const delayMs = Number(delay);

type Held = { due: number; send: () => void };
const waiting: Held[] = [];
let polling = false;

const poll = () => {
	const now = performance.now();
	while (waiting.length > 0 && (waiting[0]?.due ?? 0) <= now) {
		waiting.shift()?.send();
	}
	if (waiting.length > 0) setImmediate(poll);
	else polling = false;
};

const hold = (send: () => void) => {
	waiting.push({ due: performance.now() + delayMs, send });
	if (!polling) {
		polling = true;
		setImmediate(poll);
	}
};

const forward = (from: Socket, to: Socket) => {
	from.on("data", (chunk) =>
		hold(() => {
			if (!to.destroyed) to.write(chunk);
		}),
	);
	from.on("end", () => hold(() => to.end()));
	from.on("error", () => to.destroy());
	from.on("close", () => hold(() => to.destroy()));
};

const server = createServer((client) => {
	client.setNoDelay(true);
	const upstream = connect({ host, port: Number(port) });
	upstream.setNoDelay(true);
	forward(client, upstream);
	forward(upstream, client);
});
server.listen(0, "127.0.0.1", () => {
	const address = server.address();
	if (typeof address === "object" && address !== null) {
		process.send?.(address.port);
	}
});
process.on("SIGTERM", () => process.exit(0));
