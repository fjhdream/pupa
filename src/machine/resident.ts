import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { connectScriptPath } from "../../packages/contract/src/connect.ts";
import { writePrivateFile } from "./saved-token.ts";

const Launcher = z.discriminatedUnion("kind", [
	// The cached copy of /connect.sh starts the program, so a restart also
	// updates it. The environment is what that script needs to find Node.js and
	// to trust the server.
	z.object({
		kind: z.literal("command"),
		environment: z.record(z.string(), z.string()),
	}),
	z.object({
		kind: z.literal("app"),
		executable: z.string().min(1),
		entry: z.string().min(1),
		version: z.string(),
	}),
]);

export const ResidentOptions = z.object({
	dir: z.string().optional(),
	mounts: z.array(z.string()),
	allowRead: z.array(z.string()),
	allowDomains: z.array(z.string()),
	allowEnv: z.array(z.string()),
});
export type ResidentOptions = z.infer<typeof ResidentOptions>;

// The one program that stays in the background for a server. /connect.sh and
// the desktop app share it, so a computer that uses both is one machine.
const Installation = z.object({
	server: z.string(),
	launcher: Launcher,
	options: ResidentOptions,
});
export type Installation = z.infer<typeof Installation>;
export type AppLauncher = Extract<Installation["launcher"], { kind: "app" }>;

export function residentDir(): string {
	return join(homedir(), ".pupa", "resident");
}

export function residentFiles(server: string) {
	const base = join(residentDir(), encodeURIComponent(server));
	return {
		record: `${base}.json`,
		log: `${base}.log`,
		// Exists once the program that was last started has connected.
		connected: `${base}.connected`,
		script: `${base}.sh`,
	};
}

function readRecord(path: string): Installation | undefined {
	try {
		return Installation.safeParse(JSON.parse(readFileSync(path, "utf8"))).data;
	} catch {
		return undefined;
	}
}

export function readInstallation(server: string): Installation | undefined {
	return readRecord(residentFiles(server).record);
}

export function readInstallations(): Installation[] {
	const dir = residentDir();
	if (!existsSync(dir)) return [];
	return readdirSync(dir)
		.filter((name) => name.endsWith(".json"))
		.flatMap((name) => readRecord(join(dir, name)) ?? []);
}

export function writeInstallation(installation: Installation) {
	writePrivateFile(
		residentFiles(installation.server).record,
		`${JSON.stringify(installation, null, "\t")}\n`,
	);
}

export function serviceName(server: string): string {
	const host = new URL(server).host
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-|-$/g, "")
		.slice(0, 60);
	const hash = createHash("sha256").update(server).digest("hex").slice(0, 8);
	return `com.github.h-ai-data.pupa.machine.${host}-${hash}`;
}

export const downloadLimitSeconds = 120;

// $1 is the cached script and $2 its address.
const startLatest = [
	`if curl -fsSL --connect-timeout 10 --max-time ${downloadLimitSeconds} -o "$1.new" "$2"`,
	'then mv -f "$1.new" "$1"',
	'else rm -f "$1.new"',
	"fi",
	'exec /bin/sh "$1" --service',
].join("\n");

export function serviceProgram({ server, launcher }: Installation): {
	command: string[];
	environment: Record<string, string>;
} {
	switch (launcher.kind) {
		case "command":
			return {
				command: [
					"/bin/sh",
					"-c",
					startLatest,
					"pupa-machine",
					residentFiles(server).script,
					`${server}${connectScriptPath}`,
				],
				environment: launcher.environment,
			};
		case "app":
			return {
				command: [
					launcher.executable,
					launcher.entry,
					"--service",
					"--server",
					server,
				],
				environment: { ELECTRON_RUN_AS_NODE: "1" },
			};
		default: {
			const unreachable: never = launcher;
			return unreachable;
		}
	}
}
