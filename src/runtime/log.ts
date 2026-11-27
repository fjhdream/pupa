type Fields = Readonly<Record<string, unknown>>;

export type Logger = {
	info(event: string, fields?: Fields): void;
	warn(event: string, fields?: Fields): void;
	error(event: string, fields?: Fields): void;
};

const serialize = (_key: string, value: unknown) =>
	value instanceof Error ? { name: value.name, message: value.message } : value;

export const createLogger = (
	write: (line: string) => void = (line) => process.stderr.write(`${line}\n`),
): Logger => {
	const log = (level: string, event: string, fields: Fields = {}) =>
		write(
			JSON.stringify(
				{ at: new Date().toISOString(), level, event, ...fields },
				serialize,
			),
		);
	return {
		info: (event, fields) => log("info", event, fields),
		warn: (event, fields) => log("warn", event, fields),
		error: (event, fields) => log("error", event, fields),
	};
};
