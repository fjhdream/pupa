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

export const workspaceScrubber = (roots: string | readonly string[]) => {
	const list = typeof roots === "string" ? [roots] : roots;
	const spellings = new Set<string>();
	for (const dir of list) {
		if (dir === "") continue;
		for (const spelling of spellingsOf(dir)) {
			if (spelling !== "") spellings.add(spelling);
		}
	}
	const patterns = [...spellings]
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
