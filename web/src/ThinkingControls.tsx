import type { AgentModel } from "@pupa/contract/events.ts";
import {
	type Effort,
	effortOptions,
	shownEffort,
	type Thinking,
	thinkingLabel,
} from "@pupa/contract/thinking.ts";
import { type ReactNode, useId } from "react";
import { ArrowDownIcon, GaugeIcon } from "./icons.tsx";

const Value = ({ text }: { text: string }) =>
	text === "" ? (
		<span className="perm-row-value" />
	) : (
		<span className="perm-row-value">
			<GaugeIcon />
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
	value: string;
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
			<span className="perm-row-name">
				<code>{name}</code>
			</span>
			<Value text={value} />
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
	options: readonly { value: string; label: string }[];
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
				<span>{option.label}</span>
			</label>
		))}
	</fieldset>
);

export const ThinkingMark = ({
	model,
	thinking,
}: {
	model: AgentModel;
	thinking: Thinking | undefined;
}) => {
	const label = thinkingLabel(model, thinking);
	if (label === null) return null;
	return (
		<span className="thinking-label">
			<GaugeIcon />
			<span>{label}</span>
		</span>
	);
};

const effortValue = (model: AgentModel, thinking: Thinking): string =>
	shownEffort(model, thinking) ?? "";

const fastValue = (fast: boolean | null) =>
	fast === true ? "fast" : fast === false ? "标准速度" : "";

export const ThinkingControls = ({
	model,
	thinking,
	notice,
	open,
	onOpen,
	onChange,
	heading = "思考与速度",
}: {
	model: AgentModel;
	thinking: Thinking;
	notice: string | null;
	open: string | null;
	onOpen: (row: string | null) => void;
	onChange: (thinking: Thinking) => void;
	heading?: string;
}) => {
	const name = useId();
	const toggle = (row: string) => onOpen(open === row ? null : row);
	const efforts = effortOptions(thinking.runner, model).map((value) => ({
		value,
		label: value,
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
			case "cursor":
				if (effort === "max") return;
				onChange({ ...thinking, reasoningEffort: effort });
				return;
			default: {
				const _exhaustive: never = thinking;
				return _exhaustive;
			}
		}
	};

	return (
		<div className="field">
			<span className="field-label">{heading}</span>
			<div className="perm-rows">
				{efforts.length > 0 && (
					<Row
						name={
							thinking.runner === "claude-code"
								? "--effort"
								: thinking.runner === "codex"
									? "model_reasoning_effort"
									: "reasoning_effort"
						}
						value={effortValue(model, thinking)}
						open={open === "effort"}
						onToggle={() => toggle("effort")}
					>
						<Choices
							legend="思考强度"
							name={`${name}-effort`}
							options={efforts}
							selected={shownEffort(model, thinking)}
							onChange={setEffort}
						/>
					</Row>
				)}
				{thinking.runner === "claude-code" && (
					<Row
						name="ultracode"
						value={thinking.ultracode ? "ultracode" : "关"}
						open={open === "ultracode"}
						onToggle={() => toggle("ultracode")}
					>
						<Choices
							legend="ultracode"
							name={`${name}-ultracode`}
							options={[
								{ value: "off", label: "关" },
								{ value: "on", label: "ultracode" },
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
						name="service_tier"
						value={thinking.serviceTier ?? ""}
						open={open === "service"}
						onToggle={() => toggle("service")}
					>
						<Choices
							legend="service_tier"
							name={`${name}-tier`}
							options={[
								{ value: "off", label: "关" },
								{ value: "fast", label: "fast" },
							]}
							selected={thinking.serviceTier === "fast" ? "fast" : "off"}
							onChange={(value) =>
								onChange({
									...thinking,
									serviceTier: value === "fast" ? "fast" : null,
								})
							}
						/>
					</Row>
				)}
				{thinking.runner === "cursor" && (
					<Row
						name="fast"
						value={fastValue(thinking.fast)}
						open={open === "fast"}
						onToggle={() => toggle("fast")}
					>
						<Choices
							legend="fast"
							name={`${name}-fast`}
							options={[
								{ value: "off", label: "标准速度" },
								{ value: "on", label: "fast" },
							]}
							selected={
								thinking.fast === null ? null : thinking.fast ? "on" : "off"
							}
							onChange={(value) =>
								onChange({ ...thinking, fast: value === "on" })
							}
						/>
					</Row>
				)}
			</div>
			{notice !== null && (
				<p className="field-hint" role="status">
					{notice}
				</p>
			)}
		</div>
	);
};
