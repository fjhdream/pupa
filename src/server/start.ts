import type { AddressInfo } from "node:net";
import { type ServerType, serve } from "@hono/node-server";
import { type AppOptions, createApp } from "./app.ts";
import { createLogger } from "./log.ts";

export type RunningServer = { url: string; close(): Promise<void> };

export const startServer = async ({
	port,
	...options
}: AppOptions & { port: number }): Promise<RunningServer> => {
	const log = options.log ?? createLogger();
	const pupa = createApp({ ...options, log });
	const listening = Promise.withResolvers<AddressInfo>();
	let server: ServerType;
	let address: AddressInfo;
	try {
		server = serve(
			{ fetch: pupa.app.fetch, hostname: "127.0.0.1", port },
			listening.resolve,
		);
		server.once("error", listening.reject);
		address = await listening.promise;
	} catch (error) {
		await pupa.close();
		throw error;
	}
	server.off("error", listening.reject);
	const url = `http://127.0.0.1:${address.port}`;
	log.info("server.listening", { url, dataDir: options.dataDir });

	let closing: Promise<void> | undefined;
	const close = async () => {
		await new Promise<void>((resolve) => {
			server.close(() => resolve());
			if ("closeAllConnections" in server) server.closeAllConnections();
		});
		await pupa.close();
	};
	return {
		url,
		close: () => {
			closing ??= close();
			return closing;
		},
	};
};
