export const loopbackHostnames = ["localhost", "127.0.0.1", "[::1]"];

export const isLoopbackHostname = (hostname: string) =>
	loopbackHostnames.includes(hostname) ||
	hostname === "::1" ||
	/^127(\.\d{1,3}){3}$/.test(hostname);
