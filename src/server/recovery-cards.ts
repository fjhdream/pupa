import { AsyncLocalStorage } from "node:async_hooks";
import type { EventBody } from "../../packages/contract/src/events.ts";
import type {
	DeliveryId,
	MachineId,
	RunId,
} from "../../packages/contract/src/ids.ts";
import type { Logger } from "../runtime/log.ts";
import type { Rooms } from "./modules/rooms/index.ts";

interface RecoveryCard {
	deliveryId: DeliveryId;
	machineId: MachineId;
	machineName: string;
	runIds: RunId[];
	cause: "timeout" | "revoked";
}

type Cards = Map<string, RecoveryCard>;

const maxRunsPerCard = 8;

export function createRecoveryCards({
	rooms,
	log,
}: {
	rooms: Rooms;
	log: Logger;
}) {
	const scope = new AsyncLocalStorage<{ cards?: Cards }>();

	async function post(cards: Cards) {
		for (const { deliveryId, runIds, ...card } of cards.values()) {
			const events: EventBody[] = [];
			for (let index = 0; index < runIds.length; index += maxRunsPerCard) {
				const listed = runIds.slice(index, index + maxRunsPerCard);
				events.push({ kind: "recovery.failed", ...card, runIds: listed });
			}
			try {
				await rooms.withRoom(deliveryId, (room) => room.append(events));
			} catch (error) {
				log.error("recovery.card_failed", { error });
			}
		}
	}

	/** The runs of one machine that fail during the work share a card per room. */
	async function shareRecoveryCards<T>(work: () => Promise<T>): Promise<T> {
		const cards: Cards = new Map();
		const open: { cards?: Cards } = { cards };
		try {
			return await scope.run(open, work);
		} finally {
			// A run that fails later, in work nobody waited for, gets its own card.
			open.cards = undefined;
			await post(cards);
		}
	}

	function addToRecoveryCard(runId: RunId, card: Omit<RecoveryCard, "runIds">) {
		const shared = scope.getStore()?.cards;
		const cards: Cards = shared ?? new Map();
		const key = `${card.deliveryId}:${card.machineId}:${card.cause}`;
		const runIds = cards.get(key)?.runIds ?? [];
		cards.set(key, { ...card, runIds: [...runIds, runId] });
		if (shared === undefined) void post(cards);
	}

	return { shareRecoveryCards, addToRecoveryCard };
}
