import type { RunnerKind } from "@pupa/contract/events.ts";
import { Fragment, type ReactNode } from "react";
import type { AvatarSeed } from "./avatar-seed.ts";

const punches = [
	[
		"M0 0C1 -10 17 -10 13 -23C11 -30 4 -33 -8 -32Q-4 -30 -6 -26C-13 -18 -15 -8 0 0Z",
		[3, 5, 6],
		1,
	],
	[
		"M0 0C-5 -5 -15 -12 -14 -22C-13 -29 -6 -32 0 -32C7 -32 14 -28 14 -21C14 -11 5 -4 0 0Z",
		[4, 5, 6],
		1.03,
	],
	["M0 0C-11 -9 -20 -26 -4 -32L0 -24L6 -32C20 -24 9 -7 0 0Z", [4, 5, 6], 1.03],
	[
		"M-3 0C-6 -13 -14 -16 -13 -27Q-5 -28 12 -33C15 -22 14 -18 7 -11Q3 -7 3 0Z",
		[5, 6],
		0.99,
	],
	["M0 0Q-6 -14 -16 -20Q-5 -25 0 -35Q5 -25 16 -20Q6 -14 0 0Z", [4, 5], 1],
	[
		"M-3 0C-2 -10 -16 -13 -15 -24C-14 -34 -6 -33 0 -28C7 -34 14 -32 14 -24C14 -12 4 -11 3 0Z",
		[3, 4, 5],
		0.96,
	],
	[
		"M0 0C-18 -6 -15 -23 8 -34C3 -21 17 -20 14 -10C12 -4 6 -2 0 0Z",
		[4, 5, 6],
		0.9,
	],
	[
		"M-4 0C-11 -16 -2 -32 15 -32C7 -29 19 -17 12 -8Q6 -1 -4 0Z",
		[3, 4, 5],
		0.95,
	],
	[
		"M-4 0C-23 -21 -2 -40 18 -29C13 -27 14 -17 9 -14C4 -11 0 -12 -4 0Z",
		[3, 5],
		0.85,
	],
	[
		"M0 0C-20 -10 -16 -35 2 -35Q12 -36 19 -27C9 -31 5 -24 6 -17Q8 -6 0 0Z",
		[3, 5, 6],
		0.88,
	],
	[
		"M-6 0C-17 -9 -11 -32 6 -34Q5 -28 11 -25C23 -17 10 -4 -1 -3C6 -11 5 -19 3 -21Q-4 -16 -6 0Z",
		[3, 4, 5],
		0.89,
	],
	[
		"M-4 0C-1 -10 -18 -15 -10 -28C-7 -32 0 -30 0 -23C1 -30 8 -33 11 -28C19 -13 5 -14 4 0Z",
		[4, 5, 6],
		1,
	],
] as const;

const halves = [
	"M29 -23C7 -42 -35 -34 -37 -2C-39 19 -19 28 -8 15C-1 6 -10 -4 -21 -3C-14 -21 12 -29 29 -23Z",
	"M-31 24C-43 5 -32 -28 -11 -34C5 -40 19 -34 28 -25C5 -26 9 -1 -12 0Q-25 1 -27 -8Q-34 3 -31 24Z",
	"M-32 25Q-28 7 -36 -6C-26 -33 2 -45 29 -25C6 -26 -4 -16 -7 -1Q-24 0 -32 25Z",
	"M-34 19Q-35 -21 -13 -32C-3 -38 12 -38 26 -28C-5 -30 3 -2 -16 6Q-24 9 -26 1Q-32 8 -34 19Z",
	"M-32 19C-41 -6 -24 -35 -3 -35Q13 -36 28 -25Q9 -26 3 -10C-2 2 -23 6 -24 -9Q-31 3 -32 19Z",
	"M-32 25C-32 5 -44 -13 -21 -28Q-8 -39 21 -29C-1 -20 7 -2 -10 1C-21 2 -21 -13 -12 -17Q-25 -17 -25 2Q-24 15 -32 25Z",
] as const;

const fanCuts = [
	"M0 0C-1 -12 -19 -23 -12 -37Q-6 -49 0 -54Q20 -40 10 -24Q0 -8 0 0Z",
	"M-2 0C0 -20 -13 -31 -12 -48Q-6 -46 11 -54Q15 -33 6 -17L2 0Z",
	"M-2 0C0 -17 -17 -29 -11 -45Q-8 -53 -1 -54L2 -43L8 -51C23 -34 3 -23 2 0Z",
	"M0 0C0 -9 -19 -30 -11 -43C-5 -53 12 -56 14 -42Q17 -31 3 -17Z",
	"M-2 0L-11 -37Q-11 -45 0 -54Q10 -46 12 -39L2 0Z",
	"M0 0C-5 -20 -21 -49 -5 -51Q0 -52 2 -46Q12 -56 13 -43C15 -28 5 -19 0 0Z",
] as const;

const bands = [
	"M-36 -4Q-21 -13 -3 -7C14 -1 20 -3 36 -9Q24 17 3 9Q-17 1 -36 10Z",
	"M-37 9Q-27 -17 0 -7C14 -2 24 4 36 -9Q33 10 19 10C0 9 -13 0 -37 9Z",
	"M-36 -8C-7 0 -2 -12 13 -10Q28 -8 37 7Q23 1 0 7Q-31 15 -36 -8Z",
	"M-38 3Q-29 0 -26 -9Q-16 -12 0 -4Q12 1 35 -10C32 6 15 14 -2 8Q-23 1 -38 3Z",
	"M-36 -8Q-25 -4 -9 -8Q2 -11 11 -4Q23 3 37 -7Q34 11 12 9Q1 5 -12 9Q-31 11 -36 -8Z",
	"M-37 5C-26 -15 -14 -11 -1 -8Q20 -2 37 -8Q33 3 20 7C0 13 -10 0 -37 5Z",
] as const;

const blooms = [
	"M-11 -9C-25 -26 -16 -38 0 -38C16 -38 25 -26 11 -9L0 2Z",
	"M-10 -9Q-23 -26 0 -42Q20 -27 10 -9L0 2Z",
	"M-10 -8C-23 -30 -9 -42 0 -34C10 -43 24 -28 10 -9L0 2Z",
	"M-9 -7Q-22 -21 -13 -38Q0 -34 14 -39Q20 -20 9 -7L0 3Z",
	"M-11 -9C-23 -21 -19 -31 -11 -33Q-1 -35 0 -42Q3 -35 12 -33C22 -26 19 -16 9 -9L0 3Z",
	"M-10 -8C-15 -23 -4 -40 12 -39Q7 -30 14 -23Q20 -11 7 -6L0 3Z",
] as const;

function pick<const T extends readonly [unknown, ...unknown[]]>(
	items: T,
	unit: number,
): T[number] {
	return items[Math.floor(unit * items.length)];
}

function turn(
	count: number,
	draw: (index: number, angle: number) => ReactNode,
) {
	return Array.from({ length: count }, (_, index) => {
		const angle = (360 * index) / count;
		return <Fragment key={angle}>{draw(index, angle)}</Fragment>;
	});
}

function petals(seed: AvatarSeed, small: number) {
	const [path, counts, width] = pick(punches, seed[2]);
	const count = pick(counts, seed[0]);
	const center =
		count === 3
			? "open"
			: seed[1] < 0.34
				? "dot"
				: seed[1] < 0.72
					? "open"
					: "ring";
	const radius =
		center === "dot"
			? 10 + seed[10] * 3
			: center === "open"
				? 2.5 + seed[10] * 6 + small
				: 0;
	const weight =
		(center === "ring" ? 0.88 : center === "dot" ? 1.09 : 1) *
		width *
		{ 3: 1.58, 4: 1.22, 5: 1.02, 6: 0.87 }[count] *
		(0.85 + 0.18 * seed[5] - 0.025 * small);
	const height = (37.5 + 4.5 * seed[7] - radius) / 33;
	const angle = Math.round((seed[3] * 360) / count);
	const alternate =
		count % 2 === 0 && seed[8] < 0.58 ? 0.74 + 0.18 * seed[9] : 1;
	const bud = count <= 4 ? seed[12] > 0.48 : count === 5 && seed[12] > 0.79;
	return (
		<g
			transform={`translate(50 50) rotate(${angle}) scale(${seed[4] < 0.5 ? -1 : 1} 1)`}
		>
			{turn(count, (i, rotation) => {
				const scale = i % 2 ? alternate : 1;
				return (
					<>
						<path
							d={path}
							transform={`rotate(${rotation}) translate(0 ${-radius}) scale(${weight * scale * (bud ? 0.87 : 1)} ${height * scale})`}
						/>
						{bud && (
							<path
								d="M0 0Q-8 -7 0 -14Q8 -7 0 0Z"
								transform={`rotate(${rotation + 180 / count}) translate(0 ${-21 - 6 * seed[8]}) scale(${0.7 + seed[9] * 0.39} ${0.64 + seed[11] * 0.61})`}
							/>
						)}
					</>
				);
			})}
			{center === "dot" && <circle r={radius - 5} />}
			{center === "ring" && (
				<>
					<circle r={12 + seed[10] * 5} />
					<circle r={5 + 4 * seed[9] + small} fill="var(--avatar-paper)" />
				</>
			)}
		</g>
	);
}

function paired(seed: AvatarSeed, small: number) {
	const path = pick(halves, seed[2]);
	const split = path === halves[0];
	const gap = (split ? 4 : 2) + seed[12] * 6 + small * 0.65;
	const shift = split ? 0 : (seed[10] - 0.5) * 16;
	return (
		<>
			{turn(2, (_, angle) => (
				<g
					transform={`rotate(${angle + shift}) translate(${-gap * 0.6} ${-gap * 0.42}) scale(${0.86 + 0.19 * seed[1]} ${0.86 + seed[5] * 0.17})`}
				>
					<path d={path} />
					{split && seed[8] < 0.48 && (
						<path
							fill="var(--avatar-paper)"
							d="M-23 15Q-25 4 -14 5Q-11 15 -23 15Z"
						/>
					)}
				</g>
			))}
			{!split &&
				(seed[0] < 0.32 ? (
					<circle r={4 + seed[12] * 2} />
				) : (
					seed[0] < 0.7 && (
						<path
							d="M-2 12Q-12 0 2 -12Q12 0 -2 12Z"
							transform={`rotate(${24 + 21 * seed[7]}) scale(${0.68 + seed[12] * 0.36})`}
						/>
					)
				))}
		</>
	);
}

function fan(seed: AvatarSeed, small: number) {
	const path = pick(fanCuts, seed[2]);
	const count = seed[0] < 0.52 ? 3 : 4;
	const swing = (count === 3 ? 53 : 68) + 10 * seed[1];
	const width =
		(count === 3 ? 1.04 : 0.83) * (0.8 + seed[8] * 0.21) - small * 0.03;
	const foot =
		seed[9] < 0.45
			? "M-6 3Q-20 8 -31 1C-29 14 -19 20 -6 3Z"
			: "M-6 5Q-19 8 -27 3Q-28 11 -17 16Z";
	return (
		<g transform="translate(0 12)">
			{turn(count, (i) => {
				const position = (2 * i) / (count - 1) - 1;
				const height =
					(0.9 + 0.105 * seed[12]) *
					(1 - (0.13 + 0.1 * seed[7]) * Math.abs(position));
				return (
					<path
						d={path}
						transform={`rotate(${swing * position}) translate(0 -3) scale(${width} ${height})`}
					/>
				);
			})}
			{seed[10] < 0.35 ? (
				<path d="M-26 5Q-4 13 0 4Q7 13 26 5C20 18 8 13 0 24C-8 13 -20 18 -26 4Z" />
			) : (
				<>
					<path d={foot} />
					<path d={foot} transform="scale(-1 1)" />
					<path d="M0 7Q-13 17 0 25Q13 17 0 7Z" />
				</>
			)}
		</g>
	);
}

function waves(seed: AvatarSeed, small: number) {
	const path = pick(bands, seed[2]);
	const count = seed[0] < 0.32 ? 2 : seed[0] < 0.8 ? 3 : 4;
	const rise = (count === 4 ? 16 : count === 3 ? 22 : 37) + 3 * seed[1];
	const offset = count === 2 ? 0 : (seed[9] - 0.5) * 2;
	const height =
		(count === 4 ? 0.78 : count === 3 ? 0.99 : 1.13) * (0.85 + 0.21 * seed[5]) -
		small * 0.03;
	return (
		<>
			{turn(count, (i) => {
				const row = i - (count - 1) / 2;
				if (row === 0 && seed[11] > 0.58) {
					return turn(2, (_, angle) => (
						<path
							d="M-39 4Q-30 -16 -5 0Q-15 12 -39 4Z"
							transform={`rotate(${angle})`}
						/>
					));
				}
				const width = 1.04 - Math.abs(row) * (0.13 + 0.16 * seed[12]);
				return (
					<path
						d={path}
						transform={`translate(${(seed[7] - 0.5) * row * 7} ${row * rise + offset}) rotate(${seed[8] < 0.5 && row < 0 ? 180 : 0}) scale(${width} ${height})`}
					/>
				);
			})}
			{count === 2 &&
				(seed[10] > 0.5 ? (
					<circle r={4.8} />
				) : (
					<path d="M-18 3Q-6 -9 18 -3Q6 9 -18 3Z" />
				))}
		</>
	);
}

function bloom(seed: AvatarSeed, small: number) {
	const path = pick(blooms, seed[2]);
	const count = seed[0] < 0.19 ? 3 : seed[0] < 0.5 ? 4 : seed[0] < 0.83 ? 5 : 6;
	const width =
		{ 3: 1.25, 4: 0.96, 5: 0.8, 6: 0.66 }[count] * (0.88 + 0.21 * seed[1]);
	const slit =
		seed[8] < 0.33
			? "M0 -3Q-11 -14 0 -28Q11 -14 0 -3Z"
			: seed[8] < 0.7
				? "M-3 -7L-7 -22Q1 -22 7 -28L3 -7Z"
				: "M0 -5C-13 -23 1 -33 6 -23Q10 -17 0 -5Z";
	const shift =
		seed[9] > 0.78 && count >= 4 && path !== blooms[5] ? 180 / count : 0;
	return (
		<>
			{turn(count, (_, angle) => (
				<path
					d={path}
					transform={`rotate(${angle}) scale(${width} ${0.88 + 0.13 * seed[12]})`}
				/>
			))}
			<circle r={15 + 4 * seed[5]} />
			<g fill="var(--avatar-paper)">
				{turn(count, (_, angle) => (
					<path
						d={slit}
						transform={`rotate(${angle + shift}) scale(${width * (0.96 + 0.22 * seed[7] + 0.025 * small)} ${0.75 + 0.19 * seed[10]})`}
					/>
				))}
				{seed[11] > 0.58 && <circle r={5.5} />}
			</g>
		</>
	);
}

export function humanMark(seed: AvatarSeed, small: boolean) {
	const draw = pick([petals, petals, paired, fan, waves, bloom], seed[13]);
	const stamp = draw(seed, Number(small));
	if (draw === petals) return stamp;
	const angle =
		draw === fan
			? Math.round(seed[3] * 6) * 60 + (seed[5] - 0.5) * 39
			: seed[3] * 180;
	return (
		<g
			transform={`translate(50 50) rotate(${Math.round(angle)}) scale(${seed[4] < 0.5 ? -1 : 1} 1)`}
		>
			{stamp}
		</g>
	);
}

const cores: Record<RunnerKind, ReactNode> = {
	antigravity: (
		<path d="M20 73Q29 55 36 36Q40 23 53 22C56 45 41 67 20 73ZM59 29C63 44 72 62 78 73Q60 73 51 54Z" />
	),
	codex: (
		<>
			<path d="M22 44Q22 32 35 30L56 24C66 21 76 27 76 40V61Q76 74 62 74H35Q22 74 22 61Z" />
			<path
				d="M32 42L43 51L32 60M49 61H66"
				fill="none"
				stroke="var(--avatar-paper)"
				strokeWidth="7"
				strokeLinejoin="round"
			/>
		</>
	),
	"claude-code": (
		<path d="M47 20L57 23L54 39L68 30L74 39L59 47L78 52L74 62L56 55L62 73L51 77L47 58L36 73L28 66L41 52L22 51L23 40L41 44L31 29L41 24L48 40Z" />
	),
	cursor: (
		<path d="M22 53Q22 22 56 23Q65 24 70 29L23 58ZM76 47Q76 78 43 77L31 74Z M19 71Q36 55 79 29Q60 53 19 71Z" />
	),
};

export function agentMark(
	seed: AvatarSeed,
	small: boolean,
	runner: RunnerKind,
) {
	if (!Object.hasOwn(cores, runner)) return null;
	const sides = pick(
		[
			[0, 180],
			[180, -90],
			[-90, 0],
		],
		seed[0],
	);
	function edge(
		index: 0 | 1,
		mirror: number,
		reach: number,
		depth: number,
		tip: number,
		style: number,
	) {
		const flip = mirror < 0.5;
		const x = 15 + Math.round(58 * reach);
		const h = 9 + Math.round(7 * depth) + Number(small) - index;
		const end = 14 + Math.round(18 * tip);
		const a = 4 + Math.round(24 * tip);
		const path = pick(
			[
				`M0 0H${x + 20}C${x + 2} 0 ${x + 8} ${h} ${x - 7} ${h}Q0 ${h} 0 ${end}Z`,
				`M0 0H100V${end}Q91 ${h} 69 ${h}C${x} ${h} ${x} 1 0 ${a}Z`,
				`M${a} 0H100Q${x + 22} ${h} ${x + 9} ${h}Q${a + 12} ${h} ${a} 0Z`,
				`M0 0H100V${end}C80 ${h} ${x} -6 0 ${a}Z`,
			],
			style,
		);
		return (
			<path
				d={path}
				fill="var(--avatar-edge)"
				transform={`rotate(${sides[index]} 50 50) translate(${flip ? 100 : 0} 0) scale(${flip ? -1 : 1} 1)`}
			/>
		);
	}
	return (
		<>
			{cores[runner]}
			{edge(0, seed[1], seed[2], seed[3], seed[4], seed[5])}
			{edge(1, seed[7], seed[8], seed[9], seed[10], seed[11])}
		</>
	);
}
