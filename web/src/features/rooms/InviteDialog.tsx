import type { Delivery } from "@pupa/contract/web-api.ts";
import { useState } from "react";
import { Dialog } from "../../Dialog.tsx";
import { t } from "../../i18n.ts";
import { InviteFlow } from "../accounts/index.ts";

export const InviteDialog = ({
	delivery,
	orgName,
	onClose,
}: {
	delivery: Delivery;
	orgName?: string;
	onClose: () => void;
}) => {
	const [pending, setPending] = useState(false);
	return (
		<Dialog
			title={t(
				`邀请成员加入交付「${delivery.title}」`,
				`Invite members to “${delivery.title}”`,
			)}
			busy={pending}
			onClose={onClose}
		>
			<InviteFlow
				target={{ kind: "delivery", id: delivery.id, orgName }}
				pending={pending}
				setPending={setPending}
				onDone={onClose}
			/>
		</Dialog>
	);
};
