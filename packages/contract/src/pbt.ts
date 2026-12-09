export const defaultPbtSeed = 20261209;

type EnvMap = Readonly<Record<string, string | undefined>>;

const readProcessEnv = (): EnvMap =>
	(globalThis as { process?: { env?: EnvMap } }).process?.env ?? {};

const fnv1a32 = (input: string): number => {
	let hash = 0x811c9dc5;
	for (let i = 0; i < input.length; i += 1) {
		hash ^= input.charCodeAt(i);
		hash = Math.imul(hash, 0x01000193);
	}
	return hash | 0;
};

const parseInteger = (raw: string | undefined): number | undefined => {
	if (raw === undefined) return undefined;
	const trimmed = raw.trim();
	if (!/^-?\d+$/.test(trimmed)) return undefined;
	const value = Number(trimmed);
	return Number.isSafeInteger(value) ? value : undefined;
};

const parsePositiveNumber = (raw: string | undefined): number | undefined => {
	if (raw === undefined) return undefined;
	const value = Number(raw.trim());
	return Number.isFinite(value) && value > 0 ? value : undefined;
};

export const pbtSeedFor = (
	label: string,
	env: EnvMap = readProcessEnv(),
): number => {
	const raw = env.PUPA_PBT_SEED?.trim();
	if (raw === "random") {
		return ((Math.random() * 0x100000000) ^ fnv1a32(label)) | 0;
	}
	const explicit = parseInteger(raw);
	if (explicit !== undefined) return explicit;
	return (defaultPbtSeed ^ fnv1a32(label)) | 0;
};

export const pbtNumRuns = (
	baseRuns: number,
	env: EnvMap = readProcessEnv(),
): number => {
	const explicit = parseInteger(env.PUPA_PBT_RUNS);
	if (explicit !== undefined && explicit > 0) return explicit;
	const scale = parsePositiveNumber(env.PUPA_PBT_SCALE) ?? 1;
	return Math.max(1, Math.round(baseRuns * scale));
};

export type PbtOptionsInput<Ts extends unknown[]> = {
	runs?: number;
	examples?: Ts[];
	endOnFailure?: boolean;
	interruptAfterTimeLimit?: number;
	env?: EnvMap;
};

export type PbtParameters<Ts extends unknown[]> = {
	seed: number;
	numRuns: number;
	examples?: Ts[];
	path?: string;
	endOnFailure?: boolean;
	interruptAfterTimeLimit?: number;
};

export const pbtOptions = <Ts extends unknown[]>(
	label: string,
	options: PbtOptionsInput<Ts> = {},
): PbtParameters<Ts> => {
	const env = options.env ?? readProcessEnv();
	const params: PbtParameters<Ts> = {
		seed: pbtSeedFor(label, env),
		numRuns: pbtNumRuns(options.runs ?? 100, env),
	};
	if (options.examples !== undefined) params.examples = options.examples;
	const path = env.PUPA_PBT_PATH?.trim();
	if (path !== undefined && path !== "") params.path = path;
	if (options.endOnFailure !== undefined) {
		params.endOnFailure = options.endOnFailure;
	}
	if (options.interruptAfterTimeLimit !== undefined) {
		params.interruptAfterTimeLimit = options.interruptAfterTimeLimit;
	}
	return params;
};
