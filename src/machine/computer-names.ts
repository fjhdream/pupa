import { hostname } from "node:os";
import { DisplayName } from "../../packages/contract/src/web-api.ts";

function nameOr(read: () => string, fallback: string): string {
	try {
		return DisplayName.safeParse(read().trim().slice(0, 60)).data ?? fallback;
	} catch {
		return fallback;
	}
}

export function machineNameOfThisComputer(): string {
	return nameOr(hostname, "这台电脑");
}
