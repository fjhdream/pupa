type ConnectionState =
	| { kind: "none" }
	| { kind: "registering"; end: () => void }
	| { kind: "up"; end: () => void; since: number };

/** Where the program stands with the server right now. */
export interface Connection {
	registering(end: () => void): void;
	up(): void;
	down(): void;
	isUp(): boolean;
	/** For how long the connection has been up without a break since `moment`. */
	upFor(moment: number): number;
	/** Ends the current session, if there is one. The program then registers again. */
	drop(): void;
}

export function createConnection(): Connection {
	let state: ConnectionState = { kind: "none" };
	return {
		registering: (end) => {
			state = { kind: "registering", end };
		},
		up: () => {
			if (state.kind !== "registering") return;
			state = { kind: "up", end: state.end, since: Date.now() };
		},
		down: () => {
			state = { kind: "none" };
		},
		isUp: () => state.kind === "up",
		upFor: (moment) =>
			state.kind === "up" ? Date.now() - Math.max(state.since, moment) : 0,
		drop: () => {
			if (state.kind !== "none") state.end();
		},
	};
}
