import type { ListField, SharedContext } from "../shared/context.ts";

export type RelatedLine = { field: ListField; text: string };

const punctuation = /[^\p{L}\p{N}]+/gu;

const compact = (text: string) => text.replace(punctuation, "");

const bigrams = (text: string) => {
	const value = compact(text);
	const grams = new Set<string>();
	for (let index = 0; index < value.length - 1; index += 1) {
		grams.add(value.slice(index, index + 2));
	}
	return grams;
};

const overlap = (focus: string, item: string) => {
	const grams = bigrams(focus);
	let score = 0;
	for (const gram of bigrams(item)) {
		if (grams.has(gram)) score += 1;
	}
	return score;
};

export const relatedLine = (context: SharedContext): RelatedLine | null => {
	const focus = context.focus.trim();
	if (focus === "") return null;
	const pool = (
		[
			["constraints", context.constraints],
			["decisions", context.decisions],
			["openQuestions", context.openQuestions],
		] as const
	).flatMap(([field, items]) =>
		items.flatMap((text, index) =>
			text === focus ? [] : [{ field, text, index }],
		),
	);
	let best: (typeof pool)[number] | undefined;
	let bestScore = 0;
	for (const item of pool) {
		const score = overlap(focus, item.text);
		if (score > bestScore) {
			best = item;
			bestScore = score;
		}
	}
	// One shared pair of characters is too weak. The sample focus shares
	// 「内测」 with an open question and still shows the first constraint.
	if (best !== undefined && bestScore >= 2) {
		return { field: best.field, text: best.text };
	}
	const constraint = context.constraints.find((text) => text !== focus);
	return constraint === undefined
		? null
		: { field: "constraints", text: constraint };
};

export const foldedSummary = (
	context: SharedContext,
	related: RelatedLine | null,
): string | null => {
	const hiddenConstraints =
		context.constraints.length - (related?.field === "constraints" ? 1 : 0);
	const questions = context.openQuestions.length;
	if (hiddenConstraints <= 0 && questions <= 0) return null;
	if (hiddenConstraints > 0 && questions > 0) {
		return `另有 ${hiddenConstraints} 条限制、${questions} 个问题未展开`;
	}
	if (hiddenConstraints > 0) return `另有 ${hiddenConstraints} 条限制未展开`;
	return `另有 ${questions} 个问题未展开`;
};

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
	const doing = [context.focus, context.goal].filter(
		(text, index, all) => text !== "" && all.indexOf(text) === index,
	);
	return [
		{ id: "goal", label: "我们要做", text: prose(doing) },
		{ id: "constraints", label: "不能做", text: prose(context.constraints) },
		{ id: "decisions", label: "已经定了", text: prose(context.decisions) },
		{
			id: "openQuestions",
			label: "还没定",
			text: prose(context.openQuestions),
		},
	];
};
