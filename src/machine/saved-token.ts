import { randomBytes } from "node:crypto";
import {
	chmodSync,
	mkdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { MachineToken } from "../../packages/contract/src/machine-api.ts";

export function writePrivateFile(path: string, content: string) {
	const dir = dirname(path);
	mkdirSync(dir, { recursive: true });
	chmodSync(dir, 0o700);
	const made = `${path}.${randomBytes(6).toString("hex")}`;
	try {
		writeFileSync(made, content, { mode: 0o600, flag: "wx" });
		renameSync(made, path);
	} catch (error) {
		rmSync(made, { force: true });
		throw error;
	}
}

export function savedTokenDir(): string {
	return join(homedir(), ".pupa", "machine-tokens");
}

// One token per server, readable only by the user who runs the machine program.
export function savedTokenFor(serverUrl: string) {
	const path = join(savedTokenDir(), encodeURIComponent(serverUrl));

	function read(): MachineToken | undefined {
		try {
			return MachineToken.safeParse(readFileSync(path, "utf8").trim()).data;
		} catch {
			return undefined;
		}
	}

	return {
		path,
		read,
		save(token: MachineToken) {
			writePrivateFile(path, `${token}\n`);
		},
		// Another machine program may have saved a newer token since this one began.
		forget(token: MachineToken) {
			if (read() === token) rmSync(path, { force: true });
		},
	};
}
