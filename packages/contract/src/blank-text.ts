export const blankAsEmpty = (value: string): string => {
	const trimmed = value.trim();
	const visible = trimmed
		.replace(/\p{Default_Ignorable_Code_Point}/gu, "")
		.trim();
	return visible === "" ? "" : trimmed;
};
