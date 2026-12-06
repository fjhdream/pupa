import { spawn } from "node:child_process";
import { stopTestPostgres, testAdminUrl } from "../src/server/test-postgres.ts";

const admin = await testAdminUrl();
const args = process.argv.slice(2);
if (args[0] === "--") args.shift();
const shard = process.env.PUPA_TEST_SHARD;
if (shard) args.unshift(`--test-shard=${shard}`, "--test-concurrency=1");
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
