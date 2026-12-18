import { type ReactElement, useState } from "react";
import { Dialog } from "./Dialog.tsx";
import { t } from "./i18n.ts";
import { ChevronIcon } from "./icons.tsx";
import "./welcome.css";

export const Welcome = ({ newButton }: { newButton: ReactElement | false }) => {
	const story = t("七张半煎饼的故事", "Seven and a Half Pancakes");
	const [showStory, setShowStory] = useState(false);
	return (
		<>
			<div className="welcome">
				<img
					src="/seven-and-a-half.webp"
					alt={t(
						"七张金黄的煎饼上，是最后半张朱红色的饼。",
						"Half a vermilion pancake rests on seven golden pancakes.",
					)}
					width="980"
					height="784"
				/>
				<div>
					<h2>{t("每一步，都算数。", "Every step counts.")}</h2>
					{!newButton && (
						<p>
							{t(
								"受邀后，交付会出现在这里。",
								"Invited deliveries appear here.",
							)}
						</p>
					)}
					<div className="welcome-actions">
						{newButton}
						<button
							type="button"
							className="welcome-story"
							aria-haspopup="dialog"
							onClick={() => setShowStory(true)}
						>
							{story}
							<ChevronIcon />
						</button>
					</div>
				</div>
			</div>
			{showStory && (
				<Dialog title={story} onClose={() => setShowStory(false)}>
					<div className="form" data-copy="story">
						<p>
							{t(
								"佛经里说，有人吃了七张煎饼，又吃了半张才饱。",
								"A Buddhist parable tells of a man who ate seven pancakes. Only after another half did he feel full.",
							)}
						</p>
						<p>
							{t(
								"他懊恼起来，早知道只吃这半张，前面七张岂不白吃了？",
								"“If I’d known,” he thought, “I could have skipped the first seven and eaten just that half!”",
							)}
						</p>
						<p>
							{t(
								"一份交付能定稿，也少不了前面的草稿、提问和修改。",
								"A delivery depends just as much on the drafts, questions and revisions that came before the final version.",
							)}
						</p>
						<form method="dialog" className="dialog-actions">
							<button type="submit" className="button">
								{t("关闭", "Close")}
							</button>
						</form>
					</div>
				</Dialog>
			)}
		</>
	);
};
