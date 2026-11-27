import type { AddressInfo } from "node:net";
import {
	type Http2Bindings,
	type HttpBindings,
	type ServerType,
	serve,
} from "@hono/node-server";
import { createLogger } from "../runtime/log.ts";
import { isLoopbackHostname } from "../runtime/loopback.ts";
import { type AppOptions, createApp } from "./app.ts";

export type Fetch = (
	request: Request,
	env: HttpBindings | Http2Bindings,
) => Response | Promise<Response>;

export type RunningServer = { url: string; close(): Promise<void> };

export const startServer = async ({
	port,
	wrapFetch = (fetch) => fetch,
	...options
}: AppOptions & {
	port: number;
	wrapFetch?: (fetch: Fetch) => Fetch;
}): Promise<RunningServer> => {
	const log = options.log ?? createLogger();
	const host = options.host ?? "127.0.0.1";
	let closeHttp: (() => void) | undefined;
	const pupa = await createApp({
		...options,
		log,
		onDatabaseLockLost: () => closeHttp?.(),
	});
	const listening = Promise.withResolvers<AddressInfo>();
	let server: ServerType;
	let address: AddressInfo;
	try {
		server = serve(
			{
				fetch: wrapFetch((request, env) => pupa.app.fetch(request, env)),
				hostname: host,
				port,
			},
			listening.resolve,
		);
		server.once("error", listening.reject);
		address = await listening.promise;
	} catch (error) {
		await pupa.close();
		throw error;
	}
	server.off("error", listening.reject);
	const url = `http://${host}:${address.port}`;
	pupa.bindLocalComputer(url);
	log.info("server.listening", {
		url: options.publicUrl?.href ?? url,
		dataDir: options.dataDir,
	});
	if (options.publicUrl === undefined && !isLoopbackHostname(host)) {
		log.info("server.public_url_missing", {
			hint: "Without PUPA_PUBLIC_URL the server answers only requests addressed to localhost. Set it to the address people open.",
		});
	}

	let closing: Promise<void> | undefined;
	const close = async () => {
		await new Promise<void>((resolve) => {
			server.close(() => resolve());
			if ("closeAllConnections" in server) server.closeAllConnections();
		});
		await pupa.close();
	};
	closeHttp = () => {
		log.error("server.database_lock_lost", {
			hint: "The PostgreSQL advisory lock connection closed, so this server is stopping. Restart it after no other Pupa process is using the database.",
		});
		closing ??= close();
	};
	return {
		url,
		close: () => {
			closing ??= close();
			return closing;
		},
	};
};
