import type { HumanMember } from "../../../../../packages/contract/src/events.ts";
import { DeliveryId } from "../../../../../packages/contract/src/ids.ts";
import type { User } from "../../../../../packages/contract/src/web-api.ts";
import { type Gate, notFound, refuse } from "../../../http.ts";
import type { DeliveryRecord } from "../../../store.ts";
import { recordTiming, timeSpan } from "../../../timing.ts";
import type { SessionKey, Sessions } from "../../accounts/index.ts";
import { admit } from "../decisions.ts";
import type { Room } from "../room.ts";
import type { Rooms } from "../rooms.ts";
import type { RoomsStore } from "../store.ts";

export interface Seat {
	user: User;
	room: Room;
	member: HumanMember;
	session: SessionKey;
}

export interface ReadSeat {
	user: User;
	delivery: DeliveryRecord;
	member: HumanMember;
	session: SessionKey;
}

export function readSeatedIn({
	store,
	sessions,
}: {
	store: RoomsStore;
	sessions: Sessions;
}): Gate<[ReadSeat]> {
	return (handler) =>
		sessions.required(async (c, user, session) => {
			const id = DeliveryId.safeParse(c.req.param("id"));
			if (!id.success) return notFound(c);
			const seat = await timeSpan(c.req.raw, "seat", () =>
				store.roomSeat(id.data, user.id),
			);
			if (seat === "not_found") return notFound(c);
			if (seat === "not_member") return refuse(c, { kind: "not_member" });
			return handler(c, {
				user,
				delivery: seat.delivery,
				member: seat.member,
				session,
			});
		});
}

export function seatedIn({
	rooms,
	sessions,
}: {
	rooms: Rooms;
	sessions: Sessions;
}): Gate<[Seat]> {
	return (handler) =>
		sessions.required(async (c, user, session) => {
			const id = DeliveryId.safeParse(c.req.param("id"));
			if (!id.success) return notFound(c);
			const seatStart = performance.now();
			const response = await rooms.withRoom(id.data, async (room) => {
				let admitted = admit(room.state(), user);
				if (!admitted.ok) {
					await room.transaction(async () => {});
					admitted = admit(room.state(), user);
				}
				recordTiming(c.req.raw, "seat", performance.now() - seatStart);
				return admitted.ok
					? handler(c, { user, room, member: admitted.member, session })
					: refuse(c, admitted.rejection);
			});
			if (response === undefined) {
				recordTiming(c.req.raw, "seat", performance.now() - seatStart);
				return notFound(c);
			}
			return response;
		});
}
