// The contract version this source implements, one number for the page and
// one for the machine program. docs/reference.md「契约版本」says when each one
// goes up. src/contract/fixtures/<client>/v<N>.json holds samples recorded at
// version N; compat tests read every sample with today's schemas.
export const contractVersion = { web: 1, machine: 1 } as const;

export type ContractClient = keyof typeof contractVersion;
