import assert from "node:assert/strict";
import { test } from "node:test";
import { createLogger } from "../runtime/log.ts";
import { finishBeforeExit } from "./before-exit.ts";

function setUp(failing: "machine" | "update" | "nothing") {
	const steps: string[] = [];
	const logged: string[] = [];
	function step(name: string, fails: boolean) {
		steps.push(name);
		if (fails) throw new Error(`${name} failed`);
	}
	return {
		steps,
		logged,
		finish: () =>
			finishBeforeExit({
				stopMachine: async () => step("stop machine", failing === "machine"),
				updater: {
					stop: () => step("stop updates", false),
					applyStagedOnExit: () => {
						step("install update", failing === "update");
						return true;
					},
				},
				log: createLogger((line) => logged.push(JSON.parse(line).event)),
			}),
	};
}

const steps = ["stop updates", "stop machine", "install update"];

test("the app exits even when the update cannot be installed", async () => {
	const app = setUp("update");
	assert.equal(await app.finish(), 1);
	assert.deepEqual(app.steps, steps);
	assert.deepEqual(app.logged, ["desktop.update_failed"]);
});

test("the update is installed after this computer disconnected, also when that fails", async () => {
	const app = setUp("nothing");
	assert.equal(await app.finish(), 0);
	assert.deepEqual(app.steps, steps);
	assert.deepEqual(app.logged, []);

	const failing = setUp("machine");
	assert.equal(await failing.finish(), 1);
	assert.deepEqual(failing.steps, steps);
	assert.deepEqual(failing.logged, ["desktop.stop_failed"]);
});
