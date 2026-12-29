import { createHash } from "node:crypto";
import { readSync } from "node:fs";
import { Sha256 } from "../../packages/contract/src/workspaces.ts";

export function hashContents(fd: number, maxBytes: number, chunks?: Buffer[]) {
	const hash = createHash("sha256");
	const chunk = Buffer.allocUnsafe(64 * 1024);
	let size = 0;
	for (;;) {
		const read = readSync(fd, chunk, 0, chunk.length, null);
		if (read === 0) break;
		size += read;
		if (size > maxBytes) return undefined;
		const data = chunk.subarray(0, read);
		hash.update(data);
		chunks?.push(Buffer.from(data));
	}
	return { size, sha256: Sha256.parse(hash.digest("hex")) };
}
