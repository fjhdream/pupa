import { useSyncExternalStore } from "react";

/** Tells everyone who listens that something outside React has changed. */
export function announcer() {
	const listeners = new Set<() => void>();
	return {
		listen: (listener: () => void) => {
			listeners.add(listener);
			return () => {
				listeners.delete(listener);
			};
		},
		announce: () => {
			for (const listener of listeners) {
				listener();
			}
		},
	};
}

/** State by key that outlives the component showing it. Writing `empty` forgets the key. */
export function keyedStore<T>(empty: T) {
	const entries = new Map<string, T>();
	const { listen, announce } = announcer();
	function read(key: string) {
		return entries.get(key) ?? empty;
	}
	return {
		read,
		write: (key: string, value: T) => {
			if (value === empty) {
				entries.delete(key);
			} else {
				entries.set(key, value);
			}
			announce();
		},
		useValue: (key: string) => useSyncExternalStore(listen, () => read(key)),
	};
}
