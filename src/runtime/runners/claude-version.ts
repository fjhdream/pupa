export const minimumClaudeVersion = [2, 1, 295] as const;

const versionNumbers = (text: string): [number, number, number] | undefined => {
	const match = /(\d+)\.(\d+)(?:\.(\d+))?/.exec(text);
	if (match === null) return undefined;
	return [Number(match[1]), Number(match[2]), Number(match[3] ?? 0)];
};

// 2.1.259 accepts `--permission-prompts`. 2.1.295 makes a failed
// confinement hook block the tool instead of letting it through.
export const claudeVersionSupported = (text: string) => {
	const found = versionNumbers(text);
	if (found === undefined) return false;
	for (let index = 0; index < minimumClaudeVersion.length; index += 1) {
		const part = found[index] ?? 0;
		const minimum = minimumClaudeVersion[index] ?? 0;
		if (part !== minimum) return part > minimum;
	}
	return true;
};
