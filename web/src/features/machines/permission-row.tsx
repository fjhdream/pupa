import { type ReactNode, useId } from "react";
import { t } from "../../i18n.ts";
import { ArrowDownIcon } from "../../icons.tsx";

export type Tone = "danger" | "unavailable";

export type Choices<Value extends string> = ReadonlyArray<{
	value: Value;
	label?: string;
	tone?: "danger";
}>;

export function Tag({ label, tone }: { label?: string; tone: Tone }) {
	return (
		<span className={`perm-tag perm-tag-${tone}`}>
			{label ??
				(tone === "danger"
					? t("高风险", "High risk")
					: t("暂不可用", "Unavailable"))}
		</span>
	);
}

export function RowValue({ tone, text }: { tone?: Tone; text: string }) {
	return (
		<span className="perm-row-value">
			{tone && <Tag tone={tone} />}
			<span>{text}</span>
		</span>
	);
}

interface RowProps {
	name: string;
	title: string;
	open: boolean;
	onToggle: () => void;
}

export const FlagRow = ({
	name,
	title,
	value,
	open,
	onToggle,
	children,
}: RowProps & {
	value: ReactNode;
	children: ReactNode;
}) => (
	<>
		<button
			type="button"
			className="perm-row"
			aria-expanded={open}
			title={name}
			onClick={onToggle}
		>
			<span className="perm-row-name">{title}</span>
			{value}
			<ArrowDownIcon />
		</button>
		{open ? <div className="perm-row-panel">{children}</div> : null}
	</>
);

export function ChoiceRow<Value extends string>({
	options,
	value,
	onChange,
	...row
}: RowProps & {
	options: Choices<Value>;
	value: Value;
	onChange: (value: Value) => void;
}) {
	const name = useId();
	const selected = options.find((option) => option.value === value);
	return (
		<FlagRow {...row} value={<RowValue text={value} tone={selected?.tone} />}>
			<fieldset className="perm-options">
				<legend className="sr-only">{row.name}</legend>
				{options.map((option) => (
					<label
						key={option.value}
						className="perm-option"
						data-tone={option.tone}
					>
						<input
							type="radio"
							name={name}
							value={option.value}
							checked={value === option.value}
							onChange={() => onChange(option.value)}
						/>
						<span>{option.label ?? option.value}</span>
						{option.tone && <Tag tone={option.tone} />}
					</label>
				))}
			</fieldset>
		</FlagRow>
	);
}

export function ToggleRow({
	checked,
	onChange,
	...row
}: RowProps & {
	checked: boolean;
	onChange: (checked: boolean) => void;
}) {
	const tone = checked ? "danger" : undefined;
	const text = checked ? t("传入", "Pass") : t("不传", "Omit");
	return (
		<FlagRow {...row} value={<RowValue text={text} tone={tone} />}>
			<fieldset className="perm-options">
				<legend className="sr-only">{row.name}</legend>
				<label className="perm-option" data-tone={tone}>
					<input
						type="checkbox"
						checked={checked}
						onChange={(e) => onChange(e.target.checked)}
					/>
					<span>
						{text} {row.name}
					</span>
					{checked && <Tag tone="danger" />}
				</label>
			</fieldset>
		</FlagRow>
	);
}
