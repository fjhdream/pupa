import { userInfo } from "node:os";
import { resolve } from "node:path";
import { z } from "zod";

const Environment = z.object({
	PORT: z.coerce.number().int().min(1).max(65535).optional(),
	PUPA_DATA_DIR: z.string().min(1).optional(),
	PUPA_USER_NAME: z.string().trim().min(1).optional(),
});

export type Config = { port: number; dataDir: string; userName: string };

export const loadConfig = (
	env: NodeJS.ProcessEnv,
	defaults: { port: number; dataDir: string },
): Config => {
	const parsed = Environment.parse(env);
	return {
		port: parsed.PORT ?? defaults.port,
		dataDir: resolve(parsed.PUPA_DATA_DIR ?? defaults.dataDir),
		userName: parsed.PUPA_USER_NAME ?? userInfo().username,
	};
};
