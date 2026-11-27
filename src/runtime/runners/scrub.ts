import { realpathSync } from "node:fs";

const spellingsOf = (dir: string) => {
	try {
		const real = realpathSync.native(dir);
		return real === dir ? [dir] : [dir, real];
	} catch {
		return [dir];
	}
};

const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export const workspaceScrubber = (dir: string) => {
	const patterns = spellingsOf(dir)
		.sort((a, b) => b.length - a.length)
		.map(
			(spelling) => new RegExp(`${escaped(spelling)}(?![\\w-]|\\.[\\w-])`, "g"),
		);
	return (text: string) =>
		patterns.reduce(
			(scrubbed, pattern) => scrubbed.replace(pattern, "."),
			text,
		);
};
