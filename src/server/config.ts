import { userInfo } from "node:os";
import { resolve } from "node:path";
import { z } from "zod";

const Environment = z.object({
	PORT: z.coerce.number().int().min(1).max(65535).optional(),
	PUPA_DATA_DIR: z.string().min(1).optional(),
	PUPA_USER_NAME: z.string().trim().min(1).optional(),
});

const expected = {
	PORT: "a whole number from 1 to 65535",
	PUPA_DATA_DIR: "a path that is not empty",
	PUPA_USER_NAME: "a name that is not blank",
} satisfies Record<keyof z.infer<typeof Environment>, string>;

export class ConfigError extends Error {
	override name = "ConfigError";
}

export type Config = { port: number; dataDir: string; userName: string };

export const loadConfig = (
	env: NodeJS.ProcessEnv,
	defaults: { port: number; dataDir: string },
): Config => {
	const parsed = Environment.safeParse(env);
	if (!parsed.success) {
		const rejected = Object.entries(expected).filter(([name]) =>
			parsed.error.issues.some((issue) => issue.path[0] === name),
		);
		throw new ConfigError(
			rejected.map(([name, rule]) => `${name} must be ${rule}.`).join(" "),
		);
	}
	return {
		port: parsed.data.PORT ?? defaults.port,
		dataDir: resolve(parsed.data.PUPA_DATA_DIR ?? defaults.dataDir),
		userName: parsed.data.PUPA_USER_NAME ?? userInfo().username,
	};
};
