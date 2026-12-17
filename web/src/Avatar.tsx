import { memo } from "react";
import { agentMark, humanMark } from "./AvatarMark.tsx";
import { type AvatarMember, avatarInk, avatarSeed } from "./avatar-seed.ts";
import { initial } from "./format.ts";

export const Avatar = memo(function Avatar({
	member,
	size = "md",
}: {
	member: AvatarMember;
	size?: "sm" | "md";
}) {
	const seed = avatarSeed(member);
	const mark =
		seed &&
		(member.kind === "human"
			? humanMark(seed, size === "sm")
			: agentMark(seed, size === "sm", member.agent.runner));
	return (
		<span
			className="avatar"
			data-kind={member.kind}
			data-size={size}
			data-ink={seed && mark ? avatarInk(seed) : undefined}
			aria-hidden="true"
		>
			{mark ? (
				<svg
					viewBox="0 0 100 100"
					width="100%"
					height="100%"
					aria-hidden="true"
					focusable="false"
					fill={member.kind === "human" ? "var(--avatar-ink)" : "currentColor"}
				>
					{mark}
				</svg>
			) : (
				initial(member.displayName)
			)}
		</span>
	);
});
