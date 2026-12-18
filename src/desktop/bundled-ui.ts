import { randomBytes } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { pathToFileURL } from "node:url";
import type { Session } from "electron";
import {
	contractHeader,
	contractQuery,
	contractVersion,
} from "../../packages/contract/src/version.ts";

// These are the only two namespaces owned by the service. In particular, a
// missing chunk or a reload of an invitation must never fall back to its HTML.
const dataPath = (path: string) =>
	path.startsWith("/api/") || path.startsWith("/object-transfer/");
const signedDownload =
	/^\/api\/deliveries\/[^/]+\/(?:images|artifacts)\/[^/]+$/;

const pagePath = /^\/(?:index\.html|(?:o|d|invite|join)\/[^/]+\/?)?$/;

// Only the installed shell knows how its update is delivered. The browser
// build can keep its normal reload instructions without shipping this copy.
const updateHint =
	"在 Pupa 菜单中「检查更新…」，下载后选择「重启以更新」。若无此项，请手动安装最新版。";

const updateHintEn =
	"Choose “Check for updates…” in the Pupa menu. After the download, choose “Restart to update”. If unavailable, install the latest version manually.";

const documentResponse = (index: string) => {
	const nonce = randomBytes(18).toString("base64");
	const html = index
		.replace(
			"<head>",
			`<head><meta name="pupa-desktop" content="bundled" data-title="需要更新 Pupa 桌面版" data-hint="${updateHint}" data-title-en="Update Pupa for Mac" data-hint-en="${updateHintEn}">`,
		)
		.replaceAll("<script", `<script nonce="${nonce}"`);
	return new Response(html, {
		headers: {
			"content-type": "text/html; charset=utf-8",
			"cache-control": "no-store",
			"referrer-policy": "no-referrer",
			"content-security-policy": [
				"default-src 'none'",
				"base-uri 'none'",
				"frame-ancestors 'none'",
				"form-action 'none'",
				`script-src 'nonce-${nonce}'`,
				"style-src 'self' 'unsafe-inline'",
				"img-src 'self' data: blob:",
				"font-src 'self' data:",
				"connect-src 'self' https: http:",
			].join("; "),
		},
	});
};

// The URL seen by Chromium is still the selected service's real origin. This
// preserves the existing HttpOnly cookie jar, invite URLs and relative API/SSE
// requests. Only this origin's private partition installs a handler, not the
// picker, the local server, or the machine program.
export const installBundledUi = async (
	jar: Session,
	origin: string,
	webDir: string,
) => {
	// The partition lives longer than a window (switch away and back).
	if (jar.protocol.isProtocolHandled("https")) return;

	// Never resolve an untrusted request pathname against the filesystem. Only
	// real files in the build can be requested, not directories or symlinks.
	const files = new Map<string, string>();
	const index = await readFile(join(webDir, "index.html"), "utf8");
	for (const entry of await readdir(webDir, {
		withFileTypes: true,
		recursive: true,
	})) {
		if (!entry.isFile()) continue;
		const file = join(entry.parentPath, entry.name);
		const key = relative(webDir, file).split(sep).join("/");
		files.set(`/${key}`, pathToFileURL(file).href);
	}
	// A prior version loaded service HTML here. Don't let a worker registered
	// by that page answer navigations, but leave cookies and user settings alone.
	await jar.clearStorageData({
		origin,
		storages: ["serviceworkers", "cachestorage"],
	});
	jar.webRequest.onBeforeRequest(({ url, resourceType }, callback) => {
		const target = new URL(url);
		const own = target.origin === origin;
		// A data response must never be a document or executable resource, even
		// if a link or a redirect names an API endpoint directly.
		callback({
			cancel:
				resourceType === "subFrame" ||
				(resourceType === "mainFrame" &&
					(!own || !pagePath.test(target.pathname))) ||
				((resourceType === "script" || resourceType === "stylesheet") &&
					(!own || !files.has(target.pathname))),
		});
	});
	// Chromium cookies are scoped to hosts, not ports. A signed image GET can
	// redirect to a different origin on this same host. Strip credentials in
	// both directions, including hops inside Chromium's native redirect chain.
	jar.webRequest.onBeforeSendHeaders(({ url, requestHeaders }, callback) => {
		if (new URL(url).origin !== origin) {
			for (const name of Object.keys(requestHeaders)) {
				if (/^(cookie|authorization)$/i.test(name)) delete requestHeaders[name];
			}
		}
		callback({ requestHeaders });
	});
	jar.webRequest.onHeadersReceived(({ url, responseHeaders }, callback) => {
		if (responseHeaders && new URL(url).origin !== origin) {
			for (const name of Object.keys(responseHeaders)) {
				if (name.toLowerCase() === "set-cookie") delete responseHeaders[name];
			}
		}
		callback({ responseHeaders });
	});
	const handle = async (request: Request & { initiatorOrigin?: string }) => {
		const url = new URL(request.url);
		const service = url.origin === origin;
		if (service && !dataPath(url.pathname)) {
			if (request.method !== "GET" && request.method !== "HEAD")
				return new Response(null, { status: 405 });
			if (pagePath.test(url.pathname)) return documentResponse(index);
			const file = files.get(url.pathname);
			return file === undefined
				? new Response(null, { status: 404 })
				: jar.fetch(file);
		}
		// A presigned object-store PUT is the only cross-origin fetch the app
		// initiates. It does not get the service's credentials.
		if (
			request.initiatorOrigin !== origin ||
			(!service &&
				(request.method !== "PUT" ||
					(origin.startsWith("https:") && url.protocol !== "https:")))
		)
			return Response.error();
		try {
			// Image tags and download links cannot set version headers, unlike
			// fetch. Don't change signed URLs, event cursors or upload headers.
			const headers = new Headers(request.headers);
			if (
				service &&
				url.pathname.startsWith("/api/") &&
				!headers.has(contractHeader) &&
				!url.searchParams.has(contractQuery)
			)
				headers.set(contractHeader, contractVersion.web);
			if (request.method !== "GET" && request.method !== "HEAD")
				headers.set("origin", origin);
			return await jar.fetch(request, {
				headers,
				bypassCustomProtocolHandlers: true,
				credentials: service ? "include" : "omit",
				redirect:
					service &&
					request.method === "GET" &&
					signedDownload.test(url.pathname)
						? "follow"
						: "error",
			});
		} catch {
			return Response.error();
		}
	};
	jar.protocol.handle("http", handle);
	jar.protocol.handle("https", handle);
};
