import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { devApiProxy } from "./vite.proxy.ts";

const serverOrigin = `http://127.0.0.1:${process.env.PORT ?? 8787}`;

// Absolute paths, so the build lands in the checkout's dist/web from any
// working directory. The server, the desktop app and e2e serve it from there.
export default defineConfig({
	root: fileURLToPath(new URL("./src", import.meta.url)),
	plugins: [react()],
	build: {
		outDir: fileURLToPath(new URL("../dist/web", import.meta.url)),
		emptyOutDir: true,
	},
	server: {
		proxy: {
			"/api/": devApiProxy(serverOrigin),
			"/object-transfer/": devApiProxy(serverOrigin),
		},
	},
});
