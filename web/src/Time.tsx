import { clockTime, fullTimestamp } from "./format.ts";

export function Time({ at }: { at: string }) {
	return (
		<time className="time" dateTime={at} title={fullTimestamp(at)}>
			{clockTime(at)}
		</time>
	);
}
