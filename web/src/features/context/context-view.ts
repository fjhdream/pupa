import type { ListField, SharedContext } from "@pupa/contract/context.ts";
import { locale, t } from "../../i18n.ts";

export function sentence(text: string) {
	return locale() === "en"
		? /[。.!！？?]$/u.test(text)
			? text
			: `${text}.`
		: `${text.replace(/[。.!！？?]+$/u, "")}。`;
}

export function prose(items: readonly string[]) {
	return items.map(sentence).join(t("", " "));
}

export type SectionId = "goal" | ListField;

export interface AgreementSection {
	id: SectionId;
	label: string;
	text: string;
}

export function agreementSections(context: SharedContext): AgreementSection[] {
	return [
		{
			id: "goal",
			label: t("我们要做", "Goal"),
			text: context.goal === "" ? "" : prose([context.goal]),
		},
		{
			id: "constraints",
			label: t("不能做", "Constraints"),
			text: prose(context.constraints),
		},
		{
			id: "decisions",
			label: t("已经定了", "Decisions"),
			text: prose(context.decisions),
		},
		{
			id: "openQuestions",
			label: t("还没定", "Open questions"),
			text: prose(context.openQuestions),
		},
	];
}
