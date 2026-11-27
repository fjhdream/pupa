import type {
	ListField,
	SharedContext,
} from "../../packages/contract/src/context.ts";

export const sentence = (text: string) =>
	`${text.replace(/[。.!！？?]+$/u, "")}。`;

export const prose = (items: readonly string[]) => items.map(sentence).join("");

export type SectionId = "goal" | ListField;

export type AgreementSection = {
	id: SectionId;
	label: string;
	text: string;
};

export const agreementSections = (
	context: SharedContext,
): AgreementSection[] => {
	return [
		{
			id: "goal",
			label: "我们要做",
			text: context.goal === "" ? "" : prose([context.goal]),
		},
		{ id: "constraints", label: "不能做", text: prose(context.constraints) },
		{ id: "decisions", label: "已经定了", text: prose(context.decisions) },
		{
			id: "openQuestions",
			label: "还没定",
			text: prose(context.openQuestions),
		},
	];
};
