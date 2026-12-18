export const sessionPartition = (origin: string): string =>
	`persist:${encodeURIComponent(origin)}`;
