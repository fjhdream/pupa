import { z } from "zod";

// The contract version this source implements, one number for the page and
// one for the machine program. docs/reference.md「契约版本」says when each one
// goes up. src/contract/fixtures/<client>/v<N>.json holds samples recorded at
// version N; compat tests read every sample with today's schemas.
export const contractVersion = { web: 2, machine: 2 } as const;

export type ContractClient = keyof typeof contractVersion;

// Every request names the version of the client that sent it. EventSource
// cannot set headers, so the page's event stream uses the query parameter.
export const contractHeader = "x-pupa-contract";
export const contractQuery = "contract";

// Clients from before version 2 send no version at all.
export const unversioned = 1;

export const ContractWindow = z.object({
	current: z.int().positive(),
	oldest: z.int().positive(),
});
export type ContractWindow = z.infer<typeof ContractWindow>;
export type ContractWindows = Record<ContractClient, ContractWindow>;

export const versionOf = (sent: string | undefined): number => {
	const parsed = z.coerce.number().int().positive().safeParse(sent);
	return sent !== undefined && parsed.success ? parsed.data : unversioned;
};

export type Skew = "ok" | "client-too-old" | "server-too-old";

export const skewOf = (client: number, server: ContractWindow): Skew =>
	client < server.oldest
		? "client-too-old"
		: client > server.current
			? "server-too-old"
			: "ok";
