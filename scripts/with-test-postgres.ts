import { spawn } from "node:child_process";
import { globSync } from "node:fs";
import { stopTestPostgres, testAdminUrl } from "../src/server/test-postgres.ts";
import { balancedShard, ciTestDurations } from "./ci-shards.ts";

const args = process.argv.slice(2);
if (args[0] === "--") args.shift();
const shard = process.env.PUPA_TEST_SHARD;
if (shard) {
	if (args.some((arg) => /^--test-shard(?:=|$)/.test(arg))) {
		throw new Error("Use PUPA_TEST_SHARD without Node --test-shard.");
	}
	const patterns = args.filter(
		(arg) => !arg.startsWith("-") && arg.endsWith(".test.ts"),
	);
	const files = balancedShard(
		[...new Set(globSync(patterns))],
		ciTestDurations.server,
		shard,
	);
	args.splice(
		0,
		args.length,
		"--test-concurrency=1",
		...args.filter((arg) => !patterns.includes(arg)),
		...files,
	);
}
const admin = await testAdminUrl();
const child = spawn(process.execPath, args, {
	stdio: "inherit",
	env: { ...process.env, PUPA_TEST_ADMIN_URL: admin },
});
const stop = () => child.kill("SIGTERM");
process.once("SIGINT", stop);
process.once("SIGTERM", stop);
const code = await new Promise<number>((resolve, reject) => {
	child.once("error", reject);
	child.once("exit", (exitCode) => resolve(exitCode ?? 1));
});
await stopTestPostgres();
process.exit(code);
