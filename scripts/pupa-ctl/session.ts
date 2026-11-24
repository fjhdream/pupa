import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";

const here = dirname(fileURLToPath(import.meta.url));
export const repoRoot = resolve(here, "../..");
export const entryFile = join(repoRoot, "scripts/pupa-ctl.ts");
export const sessionsDir = join(repoRoot, ".verify", "ctl");

export const SessionName = z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}$/);

export const sessionDir = (name: string) => join(sessionsDir, name);
export const sessionFile = (name: string) =>
	join(sessionDir(name), "session.json");
export const lockFile = (name: string) => join(sessionDir(name), "daemon.lock");
export const daemonLog = (name: string) => join(sessionDir(name), "daemon.log");
export const daemonMarker = (name: string) =>
	`scripts/pupa-ctl.ts __daemon --session=${name}`;

export const SessionRecord = z.object({
	name: SessionName,
	pid: z.number().int().positive(),
	port: z.number().int().positive(),
	token: z.string().min(16),
	codeHash: z.string().min(1),
	startedAt: z.string().min(1),
});
export type SessionRecord = z.infer<typeof SessionRecord>;

export const Target = z.discriminatedUnion("kind", [
	z.object({ kind: z.literal("managed"), agent: z.enum(["scripted", "live"]) }),
	z.object({ kind: z.literal("attached"), url: z.string().min(1) }),
]);
export type Target = z.infer<typeof Target>;

export const Status = z.object({
	name: z.string(),
	target: Target,
	appUrl: z.string(),
	headed: z.boolean(),
	codeHash: z.string(),
	pids: z.object({
		daemon: z.number(),
		server: z.number().nullable(),
		vite: z.number().nullable(),
	}),
	browserConnected: z.boolean(),
	pageUrl: z.string(),
	pageResponsive: z.boolean(),
});
export type Status = z.infer<typeof Status>;

export const Call = z.object({
	command: z.string().min(1),
	args: z.array(z.string()),
	flags: z.record(z.string(), z.union([z.string(), z.boolean()])),
});
export type Call = z.infer<typeof Call>;

export const Frame = z.union([
	z.object({ out: z.string() }),
	z.object({ exit: z.number().int() }),
]);
export type Frame = z.infer<typeof Frame>;

export const tokenHeader = "x-pupa-ctl-token";

export const codeHash = () => {
	const hash = createHash("sha256").update(readFileSync(entryFile));
	for (const name of readdirSync(here).sort()) {
		if (name.endsWith(".ts") && !name.endsWith(".test.ts")) {
			hash.update(name).update(readFileSync(join(here, name)));
		}
	}
	return hash.digest("hex").slice(0, 12);
};
