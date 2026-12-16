import { type ReactElement, useState } from "react";
import { Dialog } from "./Dialog.tsx";
import { ChevronIcon } from "./icons.tsx";
import "./welcome.css";

const story = "七张半煎饼的故事";

export const Welcome = ({ newButton }: { newButton: ReactElement | false }) => {
	const [showStory, setShowStory] = useState(false);
	return (
		<>
			<div className="welcome">
				<img
					src="/seven-and-a-half.webp"
					alt="七张金黄的煎饼上，是最后半张朱红色的饼。"
					width="980"
					height="784"
				/>
				<div>
					<h2>每一步，都算数。</h2>
					{!newButton && <p>受邀后，交付会出现在这里。</p>}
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
					<div className="form">
						<p>佛经里说，有人吃了七张煎饼，又吃了半张才饱。</p>
						<p>他懊恼起来，早知道只吃这半张，前面七张岂不白吃了？</p>
						<p>一份交付能定稿，也少不了前面的草稿、提问和修改。</p>
						<form method="dialog" className="dialog-actions">
							<button type="submit" className="button">
								关闭
							</button>
						</form>
					</div>
				</Dialog>
			)}
		</>
	);
};
