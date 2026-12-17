import type { Member } from "@pupa/contract/events.ts";
import { initial } from "./format.ts";
import { AgentIcon, PersonIcon } from "./icons.tsx";

export const Avatar = ({
	member,
	size = "md",
	showKind,
}: {
	member: Pick<Member, "kind" | "displayName">;
	size?: "sm" | "md";
	showKind?: boolean;
}) => {
	const KindIcon = member.kind === "human" ? PersonIcon : AgentIcon;
	return (
		<span
			className="avatar"
			data-kind={member.kind}
			data-size={size}
			aria-hidden="true"
		>
			{showKind ? <KindIcon /> : initial(member.displayName)}
		</span>
	);
};
