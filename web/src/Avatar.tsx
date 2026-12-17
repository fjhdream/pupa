import type { Member } from "@pupa/contract/events.ts";
import { initial } from "./format.ts";

export const Avatar = ({
	member,
	size = "md",
}: {
	member: Pick<Member, "kind" | "displayName">;
	size?: "sm" | "md";
}) => (
	<span
		className="avatar"
		data-kind={member.kind}
		data-size={size}
		aria-hidden="true"
	>
		{initial(member.displayName)}
	</span>
);
