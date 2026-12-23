import { machineBundle } from "./bundle.ts";
import type { SandboxDriver } from "./driver.ts";
import type { SandboxConfig } from "./keeper.ts";

export { machineBundle, machineProgram } from "./bundle.ts";
export type {
	LiveSandbox,
	MachineLaunch,
	RailwaySettings,
	SandboxDriver,
} from "./driver.ts";
export { SandboxError } from "./driver.ts";
export type {
	RunningSandboxKeeper,
	SandboxConfig,
	SandboxKeeper,
	SandboxSettings,
} from "./keeper.ts";
export { createSandboxKeeper } from "./keeper.ts";
export type {
	FakeProgram,
	FakeSandbox,
	FakeSandboxDriver,
} from "./testing.ts";
export { createFakeSandboxDriver } from "./testing.ts";

async function sandboxDriverFor(
	config: SandboxConfig,
	injected: SandboxDriver | undefined,
): Promise<SandboxDriver> {
	if (injected !== undefined) return injected;
	const { createRailwayDriver } = await import("./railway-driver.ts");
	return createRailwayDriver(config.railway);
}

export async function loadSandboxesAtStart(
	config: SandboxConfig,
	injected: SandboxDriver | undefined,
): Promise<SandboxDriver> {
	await machineBundle();
	return sandboxDriverFor(config, injected);
}
