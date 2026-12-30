/** Orders overlapping requests for one piece of state. */
export function requestOrder() {
	let asked = 0;
	let answered = 0;
	return () => {
		asked += 1;
		const turn = asked;
		return {
			/** True until a newer request starts. */
			latest: () => turn === asked,
			/** True unless a newer request answered first. A poll slower than its interval still counts. */
			settle: () => {
				if (turn < answered) return false;
				answered = turn;
				return true;
			},
		};
	};
}
