import { join } from "node:path";
import { type Config, loadConfig } from "../server/config.ts";

export const loadDesktopConfig = (
	env: NodeJS.ProcessEnv,
	userData: string,
): Config => {
	const { PORT: _ambient, ...own } = env;
	return {
		...loadConfig(own, { port: 0, dataDir: join(userData, "data") }),
		port: 0,
	};
};
