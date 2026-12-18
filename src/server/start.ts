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

export type RunningServer = {
	url: string;
	publicUrl?: string;
	close(): Promise<void>;
};

const formatUrlHost = (host: string): string =>
	host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;

export const startServer = async ({
	port,
	wrapFetch = (fetch) => fetch,
	log = createLogger(),
	...options
}: AppOptions & {
	port: number;
	wrapFetch?: (fetch: Fetch) => Fetch;
}): Promise<RunningServer> => {
	const { host, publicUrl } = options;
	const pupa = await createApp({ ...options, log });
	const listening = Promise.withResolvers<AddressInfo>();
	let server: ServerType;
	let address: AddressInfo;
	try {
		server = serve(
			{ fetch: wrapFetch(pupa.app.fetch), hostname: host, port },
			listening.resolve,
		);
		server.once("error", listening.reject);
		address = await listening.promise;
	} catch (error) {
		await pupa.close();
		throw error;
	}
	server.off("error", listening.reject);

	const drainMs = options.shutdownDrainMs ?? 5_000;
	const closeHttpServer = async (graceMs = drainMs) => {
		await new Promise<void>((resolve) => {
			let settled = false;
			let forceTimer: ReturnType<typeof setTimeout> | undefined;
			const finish = () => {
				if (settled) return;
				settled = true;
				if (forceTimer !== undefined) {
					clearTimeout(forceTimer);
					forceTimer = undefined;
				}
				resolve();
			};
			server.close(finish);
			if (
				"closeIdleConnections" in server &&
				typeof server.closeIdleConnections === "function"
			) {
				server.closeIdleConnections();
			}
			if (graceMs <= 0) {
				if ("closeAllConnections" in server) server.closeAllConnections();
				return;
			}
			forceTimer = setTimeout(() => {
				forceTimer = undefined;
				if ("closeAllConnections" in server) server.closeAllConnections();
			}, graceMs);
			forceTimer.unref();
		});
	};

	const url = `http://${formatUrlHost(host)}:${address.port}`;
	log.info("server.listening", {
		url: publicUrl?.href ?? url,
		dataDir: options.dataDir,
	});
	if (publicUrl === undefined && !isLoopbackHostname(host)) {
		log.info("server.public_url_missing", {
			hint: "Without PUPA_PUBLIC_URL the server answers only requests addressed to localhost. Set it to the address people open.",
		});
	}

	let closing: Promise<void> | undefined;
	async function close() {
		pupa.beginDrain();
		await closeHttpServer();
		await pupa.close();
	}
	return {
		url,
		...(publicUrl === undefined ? {} : { publicUrl: publicUrl.href }),
		close: () => {
			closing ??= close();
			return closing;
		},
	};
};
