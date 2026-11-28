import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	ConfigError,
	type LocalConfig,
	loadConfig,
	type SharedConfig,
} from "../server/config.ts";

// The app always serves the page built into it, also inside Pupa.app.
const bundledWeb = fileURLToPath(new URL("../../dist/web", import.meta.url));

export type DesktopConfig = {
	// This computer's own data, in local mode.
	local: LocalConfig;
	// The existing database the login shell names, served to this computer
	// only, or why there is none.
	database:
		| { available: true; config: SharedConfig }
		| { available: false; reason: string };
};

// The app serves only this computer on a port of its own, whatever a login
// shell says for a shared server's address and page.
export const loadDesktopConfig = (
	env: NodeJS.ProcessEnv,
	userData: string,
): DesktopConfig => {
	const {
		PORT: _port,
		PUPA_HOST: _host,
		PUPA_PUBLIC_URL: _publicUrl,
		PUPA_WEB_DIR: _webDir,
		DATABASE_URL: databaseUrl,
		...own
	} = env;
	const defaults = {
		port: 0,
		dataDir: join(userData, "data"),
		webDir: bundledWeb,
	};
	const local = { ...loadConfig(own, defaults, "local"), port: 0 };
	if (databaseUrl === undefined || databaseUrl.trim() === "") {
		return {
			local,
			database: { available: false, reason: "DATABASE_URL is not set." },
		};
	}
	try {
		const shared = loadConfig(
			{ ...own, DATABASE_URL: databaseUrl },
			defaults,
			"shared",
		);
		return {
			local,
			database: {
				available: true,
				config: {
					...shared,
					port: 0,
					mode: { ...shared.mode, host: "127.0.0.1", publicUrl: undefined },
				},
			},
		};
	} catch (error) {
		if (!(error instanceof ConfigError)) throw error;
		return { local, database: { available: false, reason: error.message } };
	}
};
