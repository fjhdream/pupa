import type { Member } from "@pupa/contract/events.ts";
import { initial } from "./format.ts";
import { AgentIcon, PersonIcon } from "./icons.tsx";

const kinds = {
	human: { Icon: PersonIcon, label: "真人" },
	agent: { Icon: AgentIcon, label: "Agent" },
};

export const Avatar = ({
	member,
	size = "md",
	showKind,
}: {
	member: Pick<Member, "kind" | "displayName">;
	size?: "sm" | "md";
	showKind?: boolean;
}) => {
	const avatar = {
		className: "avatar",
		"data-kind": member.kind,
		"data-size": size,
	};
	if (showKind) {
		const { Icon, label } = kinds[member.kind];
		return (
			<span {...avatar} role="img" aria-label={label} title={label}>
				<Icon />
			</span>
		);
	}
	return (
		<span {...avatar} aria-hidden="true">
			{initial(member.displayName)}
		</span>
	);
};
