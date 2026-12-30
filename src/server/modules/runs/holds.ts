export interface Holds<Key> {
	/** Adds a hold. The returned function ends it, and does so only once. */
	hold(key: Key): () => void;
	isHeld(key: Key): boolean;
	keys(): Key[];
}

/** Counts who still uses each key. */
export function createHolds<Key>(): Holds<Key> {
	const counts = new Map<Key, number>();
	return {
		hold: (key) => {
			counts.set(key, (counts.get(key) ?? 0) + 1);
			let isOpen = true;
			return () => {
				if (!isOpen) return;
				isOpen = false;
				const left = (counts.get(key) ?? 1) - 1;
				if (left > 0) {
					counts.set(key, left);
				} else {
					counts.delete(key);
				}
			};
		},
		isHeld: (key) => counts.has(key),
		keys: () => [...counts.keys()],
	};
}
