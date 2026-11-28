import { readFileSync, writeFileSync } from "node:fs";
import { z } from "zod";

// Which data the app opens: this computer's own, in local mode, or the
// existing database the login shell's DATABASE_URL names, as a shared server
// on this computer.
export const DataChoice = z.enum(["this-computer", "database"]);
export type DataChoice = z.infer<typeof DataChoice>;

const Remembered = z.object({ data: DataChoice });

export const rememberedChoice = (file: string): DataChoice | undefined => {
	try {
		return Remembered.parse(JSON.parse(readFileSync(file, "utf8"))).data;
	} catch {
		return undefined;
	}
};

export const rememberChoice = (file: string, data: DataChoice) => {
	writeFileSync(file, `${JSON.stringify({ data })}\n`);
};

// The person's last pick, else the existing database when there is one. With
// no usable DATABASE_URL, only this computer's data can open.
export const dataToOpen = (
	remembered: DataChoice | undefined,
	databaseAvailable: boolean,
): DataChoice =>
	databaseAvailable ? (remembered ?? "database") : "this-computer";
