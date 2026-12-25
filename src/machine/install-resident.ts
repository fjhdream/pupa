import { rmSync } from "node:fs";
import type { MachineToken } from "../../packages/contract/src/machine-api.ts";
import {
	type Installation,
	residentFiles,
	writeInstallation,
} from "./resident.ts";
import { savedTokenFor } from "./saved-token.ts";
import { serviceManager } from "./service-managers.ts";

// Replaces whatever ran before. Stopping comes first, so the old program can
// neither read half of the new files nor report itself as the new one.
export async function installResident(
	installation: Installation,
	token: MachineToken,
): Promise<{ outlivesLogin: boolean }> {
	const { server } = installation;
	await serviceManager.stop(server);
	savedTokenFor(server).save(token);
	writeInstallation(installation);
	rmSync(residentFiles(server).connected, { force: true });
	return serviceManager.start(installation);
}

export async function uninstallResident(server: string) {
	await serviceManager.remove(server);
	const { record, script, connected } = residentFiles(server);
	for (const path of [
		record,
		script,
		`${script}.new`,
		connected,
		savedTokenFor(server).path,
	]) {
		rmSync(path, { force: true });
	}
}
