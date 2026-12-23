import type { RoomCheck } from "@pupa/contract/room.ts";
import { at, ids, person, writer } from "./samples.ts";

/** A check an agent proposed, with what people decided and how it last ran. */
export function check(
	{
		title = "全部测试通过",
		command = "pnpm test",
		status = "proposed",
	}: {
		title?: string;
		command?: string;
		status?: "proposed" | "declined" | "accepted" | "passed" | "failed";
	} = {},
	index = 0,
): RoomCheck {
	const base = {
		id: ids.check(index),
		title,
		command,
		proposedBy: writer,
		proposedAt: at("09:30:00"),
	};
	if (status === "proposed") return base;
	const agreed = status !== "declined";
	const decision = {
		by: person,
		at: at("09:42:00"),
		agreed,
		authorizesRun: agreed,
	};
	if (status === "declined" || status === "accepted") {
		return { ...base, decision };
	}
	const passed = status === "passed";
	return {
		...base,
		decision,
		lastRun: {
			status,
			exitCode: passed ? 0 : 1,
			excerpt: passed ? "42 passed" : "39 passed, 3 failed",
			durationMs: 12_400,
			runId: ids.run("writer"),
			at: at("10:05:00"),
		},
	};
}
