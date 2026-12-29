import { type ReactElement, useState } from "react";
import { Dialog } from "./Dialog.tsx";
import { t } from "./i18n.ts";
import { ChevronIcon } from "./icons.tsx";
import "./welcome.css";

export const Welcome = ({ newButton }: { newButton: ReactElement | false }) => {
	const story = t("七张半煎饼", "Seven and a Half Pancakes");
	const [showStory, setShowStory] = useState(false);
	return (
		<>
			<div className="welcome">
				<img
					src="/seven-and-a-half.webp"
					alt={t(
						"七张金黄煎饼，叠着半张朱红",
						"Seven golden pancakes topped with a vermilion half",
					)}
					width="980"
					height="784"
				/>
				<div>
					<h2>{t("每一步，都算数。", "Every step counts.")}</h2>
					{!newButton && (
						<p>
							{t("受邀的交付会显示在这里", "Invited deliveries appear here")}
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
								"佛经里，有人吃到第七张半煎饼才饱，便悔前七张白吃。",
								"In a Buddhist parable, a man is full after seven and a half pancakes and rues the first seven.",
							)}
						</p>
						<p>
							{t(
								"定稿亦然，少不了先前的提问、草稿与修改。",
								"A delivery, too, rests on every question, draft and revision before it.",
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
