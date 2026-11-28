import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { type LocalConfig, loadConfig } from "../server/config.ts";

// The app always serves the page built into it, also inside Pupa.app.
const bundledWeb = fileURLToPath(new URL("../../dist/web", import.meta.url));

// The app runs Pupa in local mode. A login shell's settings for a shared
// server, such as its DATABASE_URL, are not for this app, so it drops them.
export const loadDesktopConfig = (
	env: NodeJS.ProcessEnv,
	userData: string,
): LocalConfig => {
	const {
		PORT: _port,
		PUPA_HOST: _host,
		PUPA_PUBLIC_URL: _publicUrl,
		PUPA_WEB_DIR: _webDir,
		DATABASE_URL: _databaseUrl,
		...own
	} = env;
	return {
		...loadConfig(
			own,
			{ port: 0, dataDir: join(userData, "data"), webDir: bundledWeb },
			"local",
		),
		port: 0,
	};
};
