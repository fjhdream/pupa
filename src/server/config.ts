import { userInfo } from "node:os";
import { resolve } from "node:path";
import { z } from "zod";

const Environment = z.object({
	PORT: z.coerce.number().int().min(1).max(65535).default(8787),
	PUPA_DATA_DIR: z.string().min(1).default("./data"),
	PUPA_USER_NAME: z.string().trim().min(1).optional(),
});

export type Config = { port: number; dataDir: string; userName: string };

export const loadConfig = (env: NodeJS.ProcessEnv): Config => {
	const parsed = Environment.parse(env);
	return {
		port: parsed.PORT,
		dataDir: resolve(parsed.PUPA_DATA_DIR),
		userName: parsed.PUPA_USER_NAME ?? userInfo().username,
	};
};
