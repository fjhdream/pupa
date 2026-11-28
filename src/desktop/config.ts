import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig, type SharedConfig } from "../server/config.ts";

// The app always serves the page built into it, also inside Pupa.app.
const bundledWeb = fileURLToPath(new URL("../../dist/web", import.meta.url));

export const loadDesktopConfig = (
	env: NodeJS.ProcessEnv,
	userData: string,
): SharedConfig => {
	const {
		PORT: _port,
		PUPA_HOST: _host,
		PUPA_PUBLIC_URL: _publicUrl,
		PUPA_WEB_DIR: _webDir,
		...own
	} = env;
	return {
		...loadConfig(
			own,
			{ port: 0, dataDir: join(userData, "data"), webDir: bundledWeb },
			"shared",
		),
		port: 0,
	};
};
