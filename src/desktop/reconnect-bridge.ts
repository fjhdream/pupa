import { net, session } from "electron";
import { paths } from "../../packages/contract/src/web-api.ts";
import { desktopReconnectResponse } from "./remote-machine.ts";

export type ReconnectSlot = {
	origin: string | undefined;
	needed(): boolean;
	accept(): boolean;
};

const slots = new Map<string, ReconnectSlot>();
const installed = new Set<string>();

const sameSiteOf = (
	value: string,
): "lax" | "strict" | "no_restriction" | undefined => {
	if (value === "lax") return "lax";
	if (value === "strict") return "strict";
	if (value === "none") return "no_restriction";
	return undefined;
};

// A forwarded response does not land its Set-Cookie in the partition by
// itself. Keep the attributes the server sent so the next request includes it.
const keepSetCookie = async (
	jar: Electron.Session,
	url: string,
	header: string,
) => {
	const [pair, ...attributes] = header.split(";").map((part) => part.trim());
	const split = pair?.indexOf("=") ?? -1;
	if (pair === undefined || split <= 0) return;
	const name = pair.slice(0, split);
	const value = pair.slice(split + 1);
	let path: string | undefined;
	let httpOnly = false;
	let secure = false;
	let sameSite: "lax" | "strict" | "no_restriction" | undefined;
	let expirationDate: number | undefined;
	for (const attribute of attributes) {
		const [rawKey, ...rest] = attribute.split("=");
		const key = rawKey?.toLowerCase();
		const attr = rest.join("=");
		if (key === "httponly") httpOnly = true;
		if (key === "secure") secure = true;
		if (key === "path" && attr !== "") path = attr;
		if (key === "samesite") sameSite = sameSiteOf(attr.toLowerCase());
		if (key === "max-age") {
			const seconds = Number(attr);
			if (Number.isFinite(seconds)) {
				expirationDate = Math.floor(Date.now() / 1000) + seconds;
			}
		}
	}
	await jar.cookies.set({
		url,
		name,
		value,
		...(path === undefined ? {} : { path }),
		httpOnly,
		secure,
		...(sameSite === undefined ? {} : { sameSite }),
		...(expirationDate === undefined ? {} : { expirationDate }),
	});
};

export const watchDesktopReconnect = (
	partition: string,
	slot: ReconnectSlot,
) => {
	slots.set(partition, slot);
	if (installed.has(partition)) return;
	installed.add(partition);
	const jar = session.fromPartition(partition);
	const handler = async (request: Request) => {
		const url = new URL(request.url);
		const current = slots.get(partition);
		if (
			current?.origin === url.origin &&
			url.pathname === paths.desktopReconnect
		) {
			const reply = desktopReconnectResponse(
				request.method,
				current.needed(),
				current.accept,
			);
			return new Response(reply.body === "" ? null : reply.body, {
				status: reply.status,
				headers:
					reply.body === ""
						? undefined
						: { "content-type": "application/json" },
			});
		}
		const response = await net.fetch(request, {
			bypassCustomProtocolHandlers: true,
			redirect: "manual",
		});
		const headers = response.headers.getSetCookie?.() ?? [];
		for (const header of headers) {
			await keepSetCookie(jar, request.url, header).catch(() => undefined);
		}
		return response;
	};
	jar.protocol.handle("http", handler);
	jar.protocol.handle("https", handler);
};
