// An HTTP proxy in front of the server that loses or holds back chosen
// responses after the server has handled the request, as a network that
// fails at the wrong moment does.
import { createServer, request } from "node:http";
import type { AddressInfo } from "node:net";

export type Fault = {
	method: string;
	path: RegExp;
	// lose: the client's socket closes once the server has answered.
	// hold: the answer reaches the client after holdMs.
	action: "lose" | "hold";
	holdMs?: number;
	times: number;
};

export const startFaultProxy = async (target: string) => {
	const upstream = new URL(target);
	const faults: Fault[] = [];
	const hits: {
		method: string;
		path: string;
		action: string;
		status: number;
	}[] = [];
	const server = createServer((incoming, outgoing) => {
		const fault = faults.find(
			(candidate) =>
				candidate.times > 0 &&
				candidate.method === incoming.method &&
				candidate.path.test(incoming.url ?? ""),
		);
		if (fault !== undefined) fault.times -= 1;
		const forwarded = request(
			{
				host: upstream.hostname,
				port: upstream.port,
				method: incoming.method,
				path: incoming.url,
				headers: { ...incoming.headers, host: upstream.host },
			},
			(answer) => {
				hits.push({
					method: incoming.method ?? "",
					path: incoming.url ?? "",
					action: fault?.action ?? "pass",
					status: answer.statusCode ?? 0,
				});
				if (fault?.action === "lose") {
					answer.resume();
					answer.on("end", () => incoming.socket.destroy());
					return;
				}
				const send = () => {
					outgoing.writeHead(answer.statusCode ?? 502, answer.headers);
					answer.pipe(outgoing);
				};
				if (fault?.action === "hold") setTimeout(send, fault.holdMs ?? 0);
				else send();
			},
		);
		forwarded.on("error", () => outgoing.destroy());
		outgoing.on("close", () => forwarded.destroy());
		incoming.pipe(forwarded);
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as AddressInfo;
	return {
		url: `http://127.0.0.1:${port}`,
		add: (fault: Fault) => faults.push(fault),
		hits,
		close: () =>
			new Promise<void>((resolve) => {
				server.closeAllConnections();
				server.close(() => resolve());
			}),
	};
};
