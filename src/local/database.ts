import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import {
	existsSync,
	mkdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { z } from "zod";
import type { Logger } from "../runtime/log.ts";

export class LocalDataInUseError extends Error {
	override name = "LocalDataInUseError";
	readonly dataDir: string;

	constructor(dataDir: string) {
		super(
			`Another Pupa is using the data folder ${dataDir}. Quit it first, or give this one another data folder.`,
		);
		this.dataDir = dataDir;
	}
}

export type LocalDatabase = { url: string; stop(): Promise<void> };

const Binaries = z.object({ postgres: z.string(), initdb: z.string() });
type Binaries = z.infer<typeof Binaries>;

const Hydrate = z.object({ hydrateSymlinks: z.function() });

// The PostgreSQL build that embedded-postgres installs for this platform.
// Importing embedded-postgres itself would take over SIGINT and SIGTERM.
// The build ships its library symlinks as a list that its install script
// recreates, and pnpm skips install scripts, so recreate them here first.
const binaries = async (): Promise<Binaries> => {
	const platform = process.platform === "win32" ? "windows" : process.platform;
	const embedded = createRequire(import.meta.url).resolve("embedded-postgres");
	const build = createRequire(embedded).resolve(
		`@embedded-postgres/${platform}-${process.arch}`,
	);
	const hydrate = Hydrate.parse({
		...(await import(
			pathToFileURL(join(build, "..", "..", "scripts", "hydrate-symlinks.js"))
				.href
		)),
	});
	await hydrate.hydrateSymlinks();
	return Binaries.parse({ ...(await import(pathToFileURL(build).href)) });
};

const freePort = () =>
	new Promise<number>((resolve, reject) => {
		const probe = createServer();
		probe.once("error", reject);
		probe.listen(0, "127.0.0.1", () => {
			const address = probe.address();
			probe.close(() =>
				typeof address === "object" && address !== null
					? resolve(address.port)
					: reject(new Error("Could not find a free port.")),
			);
		});
	});

const readOrCreatePassword = (file: string) => {
	if (existsSync(file)) return readFileSync(file, "utf8").trim();
	const password = randomBytes(24).toString("hex");
	const temporary = `${file}.${randomBytes(4).toString("hex")}.tmp`;
	writeFileSync(temporary, `${password}\n`, { mode: 0o600 });
	renameSync(temporary, file);
	return password;
};

const run = (command: string, args: readonly string[]) =>
	new Promise<void>((resolve, reject) => {
		const child = spawn(command, args, {
			stdio: ["ignore", "ignore", "pipe"],
			env: { ...process.env, LC_ALL: "C" },
		});
		let output = "";
		child.stderr.on("data", (chunk: Buffer) => {
			output = `${output}${chunk.toString()}`.slice(-8192);
		});
		child.once("error", reject);
		child.once("exit", (code) =>
			code === 0
				? resolve()
				: reject(new Error(`${command} failed with code ${code}: ${output}`)),
		);
	});

// initdb writes into a folder beside the cluster and the result is renamed
// into place, so a run that stopped halfway leaves nothing that looks like
// a cluster.
const initialise = async (
	initdb: string,
	cluster: string,
	passwordFile: string,
) => {
	const temporary = `${cluster}.init`;
	rmSync(temporary, { recursive: true, force: true });
	await run(initdb, [
		`--pgdata=${temporary}`,
		"--auth=scram-sha-256",
		"--username=pupa",
		`--pwfile=${passwordFile}`,
		"--locale=C",
		"--encoding=UTF8",
	]);
	renameSync(temporary, cluster);
};

const processOf = async (pid: number) => {
	try {
		const { stdout } = await promisify(execFile)("ps", [
			"-ww",
			"-o",
			"ppid=,command=",
			"-p",
			String(pid),
		]);
		const match = /^\s*(\d+)\s+(.*)$/.exec(stdout.trim());
		return match === null
			? undefined
			: { ppid: Number(match[1]), command: match[2] ?? "" };
	} catch {
		return undefined;
	}
};

const isAlive = (pid: number) => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};

const postgresArgs = (cluster: string, port: number) => [
	"-D",
	cluster,
	"-p",
	String(port),
	"-c",
	"listen_addresses=127.0.0.1",
	"-c",
	"unix_socket_directories=",
];

// A Pupa that crashed leaves its PostgreSQL running. Only a postgres started
// for this cluster is ever signalled, and only once its parent is gone.
const stopLeftover = async (cluster: string, dataDir: string, log: Logger) => {
	let pid: number;
	try {
		pid = Number(
			readFileSync(join(cluster, "postmaster.pid"), "utf8").split("\n")[0],
		);
	} catch {
		return;
	}
	if (!Number.isInteger(pid) || pid <= 0) return;
	const found = await processOf(pid);
	const ours = postgresArgs(cluster, 0).slice(0, 2).join(" ");
	if (found === undefined || !found.command.includes(`/postgres ${ours} -p `)) {
		return;
	}
	if (found.ppid !== 1) throw new LocalDataInUseError(dataDir);
	log.warn("local.database_leftover", {
		pid,
		hint: "An earlier Pupa stopped without closing its database. Pupa stops that database before starting its own.",
	});
	process.kill(pid, "SIGINT");
	const until = Date.now() + 30_000;
	while (isAlive(pid)) {
		if (Date.now() > until) {
			throw new Error(
				`The PostgreSQL left running by an earlier Pupa (process ${pid}) did not stop. Stop it, then start Pupa again.`,
			);
		}
		await sleep(50);
	}
};

const startPostgres = async (
	postgres: string,
	cluster: string,
	log: Logger,
) => {
	const port = await freePort();
	// Its own process group, so Ctrl-C reaches only Pupa, which closes the
	// server before it stops the database.
	const child = spawn(postgres, postgresArgs(cluster, port), {
		detached: true,
		stdio: ["ignore", "ignore", "pipe"],
		env: { ...process.env, LC_ALL: "C" },
	});
	let output = "";
	let ready = false;
	const started = Promise.withResolvers<void>();
	child.stderr.on("data", (chunk: Buffer) => {
		output = `${output}${chunk.toString()}`.slice(-8192);
		if (!ready && output.includes("ready to accept connections")) {
			ready = true;
			started.resolve();
		}
	});
	child.once("error", started.reject);
	child.once("exit", (code, signal) => {
		if (!ready) {
			started.reject(
				new Error(
					`PostgreSQL stopped before it was ready (${code ?? signal}): ${output}`,
				),
			);
		} else if (signal !== "SIGINT" && code !== 0) {
			log.error("local.database_exited", { code, signal });
		}
	});
	await started.promise;
	return { child, port };
};

export const openLocalDatabase = async ({
	dataDir,
	log,
}: {
	dataDir: string;
	log: Logger;
}): Promise<LocalDatabase> => {
	mkdirSync(dataDir, { recursive: true });
	const cluster = join(dataDir, "postgres");
	const { postgres, initdb } = await binaries();
	const password = readOrCreatePassword(join(dataDir, "postgres.password"));
	if (!existsSync(join(cluster, "PG_VERSION"))) {
		await initialise(initdb, cluster, join(dataDir, "postgres.password"));
		log.info("local.database_created", { dir: cluster });
	}
	await stopLeftover(cluster, dataDir, log);
	const { child, port } = await startPostgres(postgres, cluster, log);
	let stopping: Promise<void> | undefined;
	return {
		url: `postgres://pupa:${password}@127.0.0.1:${port}/postgres`,
		stop: () => {
			stopping ??= (async () => {
				if (child.exitCode !== null || child.signalCode !== null) return;
				const exited = once(child, "exit");
				child.kill("SIGINT");
				await exited;
			})();
			return stopping;
		},
	};
};
