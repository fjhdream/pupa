import assert from "node:assert/strict";
import { once } from "node:events";
import {
	type Agent,
	createServer,
	request,
	type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { createFeed } from "./feed.ts";
import { createHistogram } from "./histogram.ts";
import { routeSockets } from "./sockets.ts";

const timing = (agent: Agent) => ({
	agent,
	browserRetryMs: 50,
	now: () => performance.timeOrigin + performance.now(),
	latency: {
		message: createHistogram(),
		step: createHistogram(),
		reply: createHistogram(),
		burst: createHistogram(),
	},
	heartbeatGap: createHistogram(),
});

// A drop cuts a share of the feeds and a share of the machine programs'
// sockets. A feed socket counted as a machine's would be cut twice.
test("only the machine programs' sockets count as theirs", async () => {
	const routes = routeSockets(() => undefined);
	const open: ServerResponse[] = [];
	const server = createServer((incoming, response) => {
		if (incoming.url?.includes("/events")) {
			response.writeHead(200, { "content-type": "text/event-stream" });
			response.flushHeaders();
			open.push(response);
			return;
		}
		response.end("ok");
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const { port } = server.address() as AddressInfo;
	const feed = createFeed(
		{ host: "127.0.0.1", port, deliveryId: "dlv_0000000000000000", cookie: "" },
		timing(routes.directAgent()),
	);
	const posts = routes.directAgent({ keepAlive: true });
	try {
		assert.equal(await feed.start(), 200);
		await new Promise<void>((resolve) =>
			request(
				{ host: "127.0.0.1", port, path: "/post", agent: posts },
				(answer) => {
					answer.resume();
					answer.on("end", resolve);
				},
			).end(),
		);
		assert.equal(
			routes.machineSockets.size,
			0,
			"a feed or a post counted as a machine's",
		);

		// The machine programs talk through fetch.
		await (await fetch(`http://127.0.0.1:${port}/machine`)).text();
		assert.equal(routes.machineSockets.size, 1);
	} finally {
		feed.stop();
		posts.destroy();
		server.closeAllConnections();
		server.close();
	}
});
