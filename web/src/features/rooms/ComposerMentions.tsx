import type { AgentMember, Member } from "@pupa/contract/events.ts";
import type { MemberId } from "@pupa/contract/ids.ts";
import { parseMentions } from "@pupa/contract/mentions.ts";
import {
	concreteThinking,
	effortOptions,
	initialThinking,
	offersThinking,
	type Thinking,
} from "@pupa/contract/thinking.ts";
import { type Dispatch, type SetStateAction, useState } from "react";
import { Avatar } from "../../Avatar.tsx";
import type { BlockedAgents } from "../../agent-readiness.ts";
import { t } from "../../i18n.ts";
import { ThinkingControls, ThinkingMark } from "../../ThinkingControls.tsx";

type Overrides = ReadonlyMap<MemberId, Thinking>;

export function agentMentions(
	text: string,
	members: readonly Member[],
	overrides: Overrides,
) {
	const mentioned = parseMentions(text, members).flatMap((id) => {
		const member = members.find((candidate) => candidate.id === id);
		return member?.kind === "agent" ? [member] : [];
	});
	const adjustable = mentioned.filter(
		(member) =>
			offersThinking(member.agent.runner) &&
			effortOptions(member.agent.runner, member.agent.model).length > 0,
	);
	const changedThinking = mentioned.flatMap((member) => {
		if (!offersThinking(member.agent.runner)) {
			return [];
		}
		const override = overrides.get(member.id);
		if (override === undefined) {
			return [];
		}
		const saved = concreteThinking(
			member.agent.runner,
			member.agent.model,
			member.agent.thinking,
		);
		const next = concreteThinking(
			member.agent.runner,
			member.agent.model,
			override,
		);
		if (
			saved === undefined ||
			next === undefined ||
			JSON.stringify(saved) === JSON.stringify(next)
		) {
			return [];
		}
		return [{ agentId: member.id, thinking: next }];
	});

	return { adjustable, changedThinking };
}

function OnceControl({
	member,
	thinking,
	reset,
	onChange,
}: {
	member: AgentMember;
	thinking: Thinking;
	reset?: () => void;
	onChange: (thinking: Thinking) => void;
}) {
	const [open, setOpen] = useState<string | null>(null);
	return (
		<ThinkingControls
			model={member.agent.model}
			thinking={thinking}
			notice={null}
			open={open}
			onOpen={setOpen}
			onChange={onChange}
			onReset={reset}
			heading={t(
				`这一次 · ${member.displayName} @${member.handle}`,
				`This run · ${member.displayName} @${member.handle}`,
			)}
		/>
	);
}

export function MentionSettings({
	adjustable,
	changedThinking,
	overrides,
	setOverrides,
	sending,
}: ReturnType<typeof agentMentions> & {
	overrides: Overrides;
	setOverrides: Dispatch<SetStateAction<Overrides>>;
	sending: boolean;
}) {
	function thinkingFor(member: AgentMember): Thinking {
		return (
			overrides.get(member.id) ??
			member.agent.thinking ??
			initialThinking(member.agent.runner, member.agent.model)
		);
	}
	const settings = (
		<div className="mention-once" inert={sending}>
			{adjustable.map((member) => (
				<OnceControl
					key={member.id}
					member={member}
					thinking={thinkingFor(member)}
					reset={
						changedThinking.some((change) => change.agentId === member.id)
							? () =>
									setOverrides((current) => {
										const copy = new Map(current);
										copy.delete(member.id);
										return copy;
									})
							: undefined
					}
					onChange={(next) =>
						setOverrides((current) => {
							const copy = new Map(current);
							copy.set(member.id, next);
							return copy;
						})
					}
				/>
			))}
		</div>
	);

	return adjustable.length > 1 ? (
		<details className="mention-settings">
			<summary>
				{t(
					`本次设置 · ${adjustable.length} 位 Agent`,
					`This run · ${adjustable.length} agents`,
				)}
				{changedThinking.length > 0 &&
					t(
						` · 已改 ${changedThinking.length} 位`,
						` · ${changedThinking.length} changed`,
					)}
			</summary>
			{settings}
		</details>
	) : (
		adjustable.length === 1 && settings
	);
}

export function MentionMenu({
	menuId,
	open,
	closed,
	activeIndex,
	blocked,
	choose,
}: {
	menuId: string;
	open: readonly Member[];
	closed: readonly Member[];
	activeIndex: number;
	blocked: BlockedAgents;
	choose: (member: Member) => void;
}) {
	return (
		(open.length > 0 || closed.length > 0) && (
			<div className="mention-menu">
				{open.length > 0 && (
					<div
						id={menuId}
						role="listbox"
						aria-label={t("提及成员", "Mention a member")}
					>
						{open.map((member, index) => (
							<div
								key={member.id}
								id={`${menuId}-${member.id}`}
								className="mention-option"
								role="option"
								aria-selected={index === activeIndex}
								tabIndex={-1}
								onMouseDown={(event) => event.preventDefault()}
								onClick={() => choose(member)}
								onKeyDown={(event) => {
									if (event.key === "Enter") {
										choose(member);
									}
								}}
								onContextMenu={(event) => event.preventDefault()}
							>
								<Avatar member={member} size="sm" />
								<span
									className="mention-option-name"
									title={member.displayName}
								>
									{member.displayName}
								</span>
								<span className="mention-option-handle">@{member.handle}</span>
								{member.kind === "agent" && (
									<>
										<span className="badge">Agent</span>
										<ThinkingMark
											runner={member.agent.runner}
											model={member.agent.model}
											thinking={member.agent.thinking}
										/>
									</>
								)}
							</div>
						))}
					</div>
				)}
				{closed.length > 0 && (
					<ul
						className="mention-blocked"
						aria-label={t("还不能提及", "Unavailable members")}
					>
						{closed.map((member) => (
							<li key={member.id} className="mention-blocked-item">
								<span className="mention-blocked-handle">@{member.handle}</span>
								<span>
									{member.displayName} · {blocked.get(member.id)?.hint}
								</span>
							</li>
						))}
					</ul>
				)}
			</div>
		)
	);
}
