// Where a load generator's sockets come from. The machine programs use
// fetch, which can neither choose a source address nor hand over its
// sockets, so net.connect is patched: every socket opened through it gets
// a source address in turn (one address has about 16k ephemeral ports)
// and counts as a machine program's, so a drop can cut it. Feeds and posts
// open theirs with an Agent from directAgent, which goes around the patch.
import { Agent, type AgentOptions, type ClientRequestArgs } from "node:http";
import { createRequire } from "node:module";
import type * as Net from "node:net";

export type SocketRoutes = {
	// Sockets the machine programs hold now.
	machineSockets: ReadonlySet<Net.Socket>;
	directAgent(options?: AgentOptions): Agent;
};

export const routeSockets = (
	pickAddress: () => string | undefined,
): SocketRoutes => {
	// The CommonJS exports object, which fetch and http also read.
	const net = createRequire(import.meta.url)("node:net") as typeof Net;
	const connect = net.connect;
	const machineSockets = new Set<Net.Socket>();
	const spread = ((...args: Parameters<typeof net.connect>) => {
		const [options] = args;
		if (
			typeof options === "object" &&
			options !== null &&
			(options as Net.TcpNetConnectOpts).localAddress === undefined
		) {
			const localAddress = pickAddress();
			if (localAddress !== undefined) {
				(options as Net.TcpNetConnectOpts).localAddress = localAddress;
			}
		}
		const socket = connect(...args);
		machineSockets.add(socket);
		socket.once("close", () => machineSockets.delete(socket));
		return socket;
	}) as typeof net.connect;
	net.connect = spread;
	net.createConnection = spread;
	return {
		machineSockets,
		// A request with agent: false gets a fresh default Agent, whose
		// sockets come through the patch, and its own createConnection is
		// ignored. An Agent that opens its sockets itself does not.
		directAgent: (options) => {
			const agent = new Agent(options);
			agent.createConnection = (options: ClientRequestArgs) =>
				connect(options as Net.NetConnectOpts);
			return agent;
		},
	};
};
