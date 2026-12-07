import type { ReactNode } from "react";
import { ArrowDownIcon } from "../../icons.tsx";

export type Tone = "ok" | "danger" | "new";

export type Choice = {
	value: string;
	label: string;
	badge?: string;
	tone?: Tone;
};

export const Tag = ({ label, tone }: { label: string; tone: Tone }) => (
	<span className={`perm-tag perm-tag-${tone}`}>{label}</span>
);

export const RowValue = ({
	badge,
	tone,
	text,
}: {
	badge?: string;
	tone?: Tone;
	text: string;
}) => (
	<span className="perm-row-value">
		{badge !== undefined && tone !== undefined ? (
			<Tag label={badge} tone={tone} />
		) : null}
		<span>{text}</span>
	</span>
);

export const FlagRow = ({
	name,
	title,
	value,
	open,
	onToggle,
	children,
}: {
	name: string;
	title: string;
	value: ReactNode;
	open: boolean;
	onToggle: () => void;
	children: ReactNode;
}) => (
	<>
		<button
			type="button"
			className="perm-row"
			aria-expanded={open}
			title={title}
			onClick={onToggle}
		>
			<span className="perm-row-name">
				<code>{name}</code>
			</span>
			{value}
			<ArrowDownIcon />
		</button>
		{open ? <div className="perm-row-panel">{children}</div> : null}
	</>
);

export const Options = ({
	legend,
	name,
	options,
	value,
	onChange,
}: {
	legend: string;
	name: string;
	options: readonly Choice[];
	value: string;
	onChange: (value: string) => void;
}) => (
	<fieldset className="perm-options">
		<legend className="sr-only">{legend}</legend>
		{options.map((option) => (
			<label key={option.value} className="perm-option" data-tone={option.tone}>
				<input
					type="radio"
					name={name}
					value={option.value}
					checked={value === option.value}
					onChange={() => onChange(option.value)}
				/>
				<span>{option.label}</span>
				{option.badge !== undefined && option.tone !== undefined ? (
					<Tag label={option.badge} tone={option.tone} />
				) : null}
			</label>
		))}
	</fieldset>
);
