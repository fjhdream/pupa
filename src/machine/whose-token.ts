import {
	MachineSelf,
	type MachineToken,
	machinePaths,
} from "../../packages/contract/src/machine-api.ts";
import { versionHeaders } from "../../packages/contract/src/version.ts";
import type { MachineTransport } from "./transport.ts";

export type TokenOwner =
	| { kind: "known"; machine: MachineSelf }
	| { kind: "rejected" }
	// The server is older than machine contract 2.7.0 and cannot say.
	| { kind: "unsupported" }
	| { kind: "unreachable"; reason: string };

export async function whoseToken(
	transport: MachineTransport,
	serverUrl: string,
	token: MachineToken,
	signal?: AbortSignal,
): Promise<TokenOwner> {
	try {
		const response = await transport.fetch(
			new URL(machinePaths.self, serverUrl),
			{
				headers: {
					...versionHeaders("machine"),
					authorization: `Bearer ${token}`,
				},
				redirect: "error",
				requestClass: "sync-meta",
				signal,
			},
		);
		if (response.ok) {
			return {
				kind: "known",
				machine: MachineSelf.parse(await response.json()),
			};
		}
		await response.body?.cancel();
		if (response.status === 401) return { kind: "rejected" };
		if (response.status === 404) return { kind: "unsupported" };
		return {
			kind: "unreachable",
			reason: `the server answered ${response.status}`,
		};
	} catch (error) {
		return {
			kind: "unreachable",
			reason: error instanceof Error ? error.message : String(error),
		};
	}
}
