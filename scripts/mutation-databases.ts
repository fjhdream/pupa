import { statfsSync } from "node:fs";
import { tmpdir } from "node:os";
import pg from "pg";

// Every test leaves a database of about 8 MB until the cluster ends. A mutation
// run starts tens of thousands of tests on one cluster, which fills the disk.
//
// No test file runs for five minutes, so an older database is finished with.
const minutes = 5;

// PUPA_TEST_ADMIN_URL can also name a server that somebody else uses. Only the
// temporary one from test-postgres.ts holds nothing but test databases.
const temporary = "pupa-postgres-";

async function connected(
	admin: string,
	work: (client: pg.Client) => Promise<void>,
) {
	const client = new pg.Client({ connectionString: admin });
	await client.connect();
	try {
		await work(client);
	} finally {
		await client.end();
	}
}

async function dropFinished(admin: string) {
	const finished: string[] = [];
	await connected(admin, async (client) => {
		const { rows } = await client.query<{ datname: string }>(
			`SELECT datname FROM pg_database
			WHERE datname ~ '^t_[0-9a-f]{16}$'
			AND strpos(current_setting('data_directory'), $2) > 0 AND NOT EXISTS (
				SELECT 1 FROM pg_stat_activity used WHERE used.datname = pg_database.datname
			) AND (pg_stat_file('base/' || oid || '/PG_VERSION', true)).modification
				< now() - $1 * interval '1 minute'`,
			[minutes, temporary],
		);
		finished.push(...rows.map(({ datname }) => datname));
	});
	// Each drop waits for a checkpoint, and drops at the same time share one.
	const queue = finished.values();
	await Promise.all(
		Array.from({ length: Math.min(8, finished.length) }, () =>
			connected(admin, async (client) => {
				for (const name of queue) {
					await client.query(`DROP DATABASE IF EXISTS ${name}`);
				}
			}),
		),
	);
}

const spareBytes = 30e9;

function stopIfDiskIsLow() {
	const { bavail, bsize } = statfsSync(tmpdir());
	if (bavail * bsize > spareBytes) return;
	console.error("Less than 30 GB of disk is left, so the run stops here.");
	process.exit(1);
}

export async function withCleanDisk(work: () => Promise<void>) {
	const admin = process.env.PUPA_TEST_ADMIN_URL;
	let cleaning = Promise.resolve();
	const timer = setInterval(() => {
		stopIfDiskIsLow();
		if (admin === undefined) return;
		cleaning = cleaning
			.then(() => dropFinished(admin))
			.catch((error) => {
				console.error("Could not drop finished databases:", error);
			});
	}, 30_000);
	try {
		await work();
	} finally {
		clearInterval(timer);
		await cleaning;
	}
}
