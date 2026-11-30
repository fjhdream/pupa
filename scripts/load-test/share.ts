// How a scenario spreads rooms and a posting rate over its load generators.

// Item i goes to part i % parts, so room i always lives on the same
// generator, with its feeds, machines and posting seats.
export const split = <T>(items: readonly T[], parts: number): T[][] =>
	Array.from({ length: parts }, (_, part) =>
		items.filter((_, index) => index % parts === part),
	);

// Each generator posts in proportion to the seats it holds, so every seat
// sees the same rate and a generator without seats is given none.
export const shareRate = (
	seatCounts: readonly number[],
	perSecond: number,
): number[] => {
	const seats = seatCounts.reduce((total, count) => total + count, 0);
	return seatCounts.map((count) =>
		seats === 0 ? 0 : (perSecond * count) / seats,
	);
};
