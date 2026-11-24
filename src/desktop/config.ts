import { join } from "node:path";
import { type Config, loadConfig } from "../server/config.ts";

export const loadDesktopConfig = (
	env: NodeJS.ProcessEnv,
	userData: string,
): Config => {
	const {
		PORT: _port,
		PUPA_HOST: _host,
		PUPA_PUBLIC_URL: _publicUrl,
		...own
	} = env;
	return {
		...loadConfig(own, { port: 0, dataDir: join(userData, "data") }),
		port: 0,
		host: "127.0.0.1",
		publicUrl: undefined,
	};
};
