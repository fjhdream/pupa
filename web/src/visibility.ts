export const whileVisible = (start: () => () => void) => {
	let stop: (() => void) | undefined;
	const sync = () => {
		if (document.hidden) {
			stop?.();
			stop = undefined;
		} else {
			stop ??= start();
		}
	};
	sync();
	document.addEventListener("visibilitychange", sync);
	return () => {
		document.removeEventListener("visibilitychange", sync);
		stop?.();
	};
};

export const pollWhileVisible = (refresh: () => void, ms = 2000) =>
	whileVisible(() => {
		refresh();
		const timer = setInterval(refresh, ms);
		return () => clearInterval(timer);
	});
