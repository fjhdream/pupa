import { net, session } from "electron";

/**
 * Fetches through the system proxy, which Node's fetch ignores. Every redirect
 * comes back to the caller, because Electron's own fetch cannot return one.
 */
export function systemFetch(
	url: URL,
	{ headers, signal }: { headers: Record<string, string>; signal: AbortSignal },
) {
	return new Promise<Response>((resolve, reject) => {
		signal.throwIfAborted();
		const request = net.request({
			url: url.href,
			session: session.fromPartition("pupa-update", { cache: false }),
			redirect: "manual",
			credentials: "omit",
			headers,
		});
		let fail = reject;
		signal.addEventListener("abort", () => {
			request.abort();
			fail(signal.reason);
		});
		request.on("error", (error) => fail(error));
		request.on("redirect", (status, _method, location) => {
			resolve(new Response(null, { status, headers: { location } }));
			request.abort();
		});
		request.on("response", (response) => {
			const body = new ReadableStream<Uint8Array>({
				start: (controller) => {
					fail = (error) => controller.error(error);
					response.on("data", (chunk) => controller.enqueue(chunk));
					response.on("end", () => controller.close());
					response.on("error", (error: Error) => fail(error));
				},
				cancel: () => request.abort(),
			});
			resolve(new Response(body, { status: response.statusCode }));
		});
		request.end();
	});
}
