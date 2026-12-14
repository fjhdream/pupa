export class DatabaseInUseError extends Error {
	override name = "DatabaseInUseError";
	readonly database: string;

	constructor(database: string) {
		super(`Another process holds the database ${database}.`);
		this.database = database;
	}
}
