import type { AgentModel, RunnerKind } from "@pupa/contract/events.ts";
import {
	type Effort,
	effortOptions,
	effortText,
	offText,
	ServiceTier,
	serviceTierOptions,
	serviceTierText,
	shownEffort,
	type Thinking,
	type ThinkingMarkKind,
	thinkingMarks,
	thinkingNotice,
	thinkingRows,
	ultracodeText,
} from "@pupa/contract/thinking.ts";
import { type ReactNode, useId } from "react";
import { t } from "./i18n.ts";
import { ArrowDownIcon, BoltIcon, BracketsIcon, GaugeIcon } from "./icons.tsx";

const MarkIcon = ({ kind }: { kind: ThinkingMarkKind }) => {
	if (kind === "effort") return <GaugeIcon />;
	if (kind === "speed") return <BoltIcon />;
	return <BracketsIcon />;
};

const Value = ({ kind, text }: { kind?: ThinkingMarkKind; text: string }) =>
	text === "" ? (
		<span className="perm-row-value thinking-value" />
	) : (
		<span className="perm-row-value thinking-value">
			{kind !== undefined ? <MarkIcon kind={kind} /> : null}
			<span>{text}</span>
		</span>
	);

const Row = ({
	name,
	value,
	open,
	onToggle,
	children,
}: {
	name: string;
	value: { kind?: ThinkingMarkKind; text: string };
	open: boolean;
	onToggle: () => void;
	children: ReactNode;
}) => (
	<>
		<button
			type="button"
			className="perm-row"
			aria-expanded={open}
			onClick={onToggle}
		>
			<span className="perm-row-name">{name}</span>
			<Value kind={value.kind} text={value.text} />
			<ArrowDownIcon />
		</button>
		{open ? <div className="perm-row-panel">{children}</div> : null}
	</>
);

const Choices = ({
	legend,
	name,
	options,
	selected,
	onChange,
}: {
	legend: string;
	name: string;
	options: readonly {
		value: string;
		label: string;
		icon?: ThinkingMarkKind;
	}[];
	selected: string | null;
	onChange: (value: string) => void;
}) => (
	<fieldset className="perm-options">
		<legend className="sr-only">{legend}</legend>
		{options.map((option) => (
			<label key={option.value} className="perm-option">
				<input
					type="radio"
					name={name}
					value={option.value}
					checked={selected === option.value}
					onChange={() => onChange(option.value)}
				/>
				<span className="thinking-choice">
					{option.icon !== undefined ? <MarkIcon kind={option.icon} /> : null}
					{option.label}
				</span>
			</label>
		))}
	</fieldset>
);

export const ThinkingMark = ({
	runner,
	model,
	thinking,
}: {
	runner: RunnerKind;
	model: AgentModel;
	thinking: Thinking | undefined;
}) => {
	const parts = thinkingMarks(model, thinking, runner);
	if (parts.length === 0) return null;
	return (
		<span className="thinking-label">
			{parts.map((part, index) => (
				<span key={part.kind} className="thinking-part">
					{index > 0 ? <span aria-hidden="true">{" · "}</span> : null}
					<MarkIcon kind={part.kind} />
					<span>{part.text}</span>
				</span>
			))}
		</span>
	);
};

export const ThinkingControls = ({
	model,
	thinking,
	notice: missingEffort,
	open,
	onOpen,
	onChange,
	onReset,
	heading = t("思考与速度", "Thinking and speed"),
}: {
	model: AgentModel;
	thinking: Thinking;
	notice: Effort | null;
	open: string | null;
	onOpen: (row: string | null) => void;
	onChange: (thinking: Thinking) => void;
	heading?: string;
	onReset?: () => void;
}) => {
	const name = useId();
	if (thinking.runner === "cursor") return null;
	const toggle = (row: string) => onOpen(open === row ? null : row);
	if (
		thinking.runner === "antigravity" &&
		effortOptions(thinking.runner, model).length === 0 &&
		missingEffort === null
	) {
		return null;
	}
	const effortRow = t(thinkingRows.effort, "Reasoning effort");
	const speedRow = t(thinkingRows.speed, "Speed");
	const ultracodeRow = t(thinkingRows.ultracode, "Ultracode");
	const selectedEffort = shownEffort(model, thinking);
	const efforts = effortOptions(thinking.runner, model).map((value) => ({
		value,
		label: effortText[value],
		icon: "effort" as const,
	}));
	const setEffort = (value: string) => {
		const effort = value as Effort;
		switch (thinking.runner) {
			case "claude-code":
				onChange({ ...thinking, effort });
				return;
			case "codex":
				onChange({ ...thinking, modelReasoningEffort: effort });
				return;
			case "antigravity":
				onChange({ ...thinking, effort });
				return;
			default: {
				const _exhaustive: never = thinking;
				return _exhaustive;
			}
		}
	};

	return (
		<div className="field">
			<span className="field-label">
				{heading}
				{onReset && (
					<button
						type="button"
						className="link-button"
						aria-label={t(`还原${heading}`, `Reset ${heading}`)}
						onClick={(event) => {
							event.currentTarget
								.closest(".field")
								?.querySelector<HTMLButtonElement>(".perm-row")
								?.focus();
							onReset();
						}}
					>
						{t("还原", "Reset")}
					</button>
				)}
			</span>
			<div className="perm-rows">
				{efforts.length > 0 && (
					<Row
						name={effortRow}
						value={{
							kind: selectedEffort === null ? undefined : "effort",
							text: selectedEffort === null ? "" : effortText[selectedEffort],
						}}
						open={open === "effort"}
						onToggle={() => toggle("effort")}
					>
						<Choices
							legend={effortRow}
							name={`${name}-effort`}
							options={efforts}
							selected={selectedEffort}
							onChange={setEffort}
						/>
					</Row>
				)}
				{thinking.runner === "claude-code" && (
					<Row
						name={ultracodeRow}
						value={
							thinking.ultracode
								? { kind: "ultracode", text: ultracodeText.on }
								: { text: ultracodeText.off }
						}
						open={open === "ultracode"}
						onToggle={() => toggle("ultracode")}
					>
						<Choices
							legend={ultracodeRow}
							name={`${name}-ultracode`}
							options={[
								{ value: "off", label: ultracodeText.off },
								{
									value: "on",
									label: ultracodeText.on,
									icon: "ultracode",
								},
							]}
							selected={thinking.ultracode ? "on" : "off"}
							onChange={(value) =>
								onChange({ ...thinking, ultracode: value === "on" })
							}
						/>
					</Row>
				)}
				{thinking.runner === "codex" && (
					<Row
						name={speedRow}
						value={
							thinking.serviceTier === null
								? { text: "" }
								: {
										kind: "speed",
										text: serviceTierText[thinking.serviceTier],
									}
						}
						open={open === "service"}
						onToggle={() => toggle("service")}
					>
						<Choices
							legend={speedRow}
							name={`${name}-tier`}
							options={[
								{ value: "off", label: t(offText, "Off") },
								...serviceTierOptions.map((value) => ({
									value,
									label: serviceTierText[value],
									icon: "speed" as const,
								})),
							]}
							selected={thinking.serviceTier ?? "off"}
							onChange={(value) => {
								const tier = ServiceTier.safeParse(value);
								onChange({
									...thinking,
									serviceTier: tier.success ? tier.data : null,
								});
							}}
						/>
					</Row>
				)}
			</div>
			{missingEffort !== null && (
				<p className="field-hint" role="status">
					{t(
						thinkingNotice(missingEffort, selectedEffort),
						selectedEffort === null
							? `This model doesn’t support ${missingEffort}.`
							: `${missingEffort} unavailable, now using ${selectedEffort}.`,
					)}
				</p>
			)}
		</div>
	);
};
