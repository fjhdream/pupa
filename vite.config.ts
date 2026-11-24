import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const serverOrigin = `http://127.0.0.1:${process.env.PORT ?? 8787}`;

export default defineConfig({
	root: "src/web",
	plugins: [react()],
	build: { outDir: "../../dist/web", emptyOutDir: true },
	server: { proxy: { "/api/": serverOrigin } },
});
