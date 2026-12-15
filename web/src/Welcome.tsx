import { type ReactElement, useState } from "react";
import { Dialog } from "./Dialog.tsx";
import { ChevronIcon } from "./icons.tsx";
import "./welcome.css";

const story = "七张半煎饼的故事";

export const Welcome = ({
	otherPeople,
	newButton,
}: {
	otherPeople: boolean;
	newButton: ReactElement | false;
}) => {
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
					<p>
						{otherPeople
							? "和同事、Agent 在房间里讨论、改稿，"
							: "和 Agent 一起讨论、改稿，"}
						<br />
						一起选出要交付的那一版。
					</p>
					{newButton}
					{otherPeople && (
						<p className="welcome-invite">
							{newButton
								? "也可以等别人邀请。"
								: "别人邀请你加入交付后，它会出现在这里。"}
						</p>
					)}
				</div>
			</div>
			<button
				type="button"
				className="welcome-story"
				aria-haspopup="dialog"
				onClick={() => setShowStory(true)}
			>
				{story}
				<ChevronIcon />
			</button>
			{showStory && (
				<Dialog title={story} onClose={() => setShowStory(false)}>
					<div className="form">
						<p>
							佛经里有这样一则故事：一个人吃了七张煎饼，还没饱。吃到第八张的一半，他饱了，便懊恼起来：“早知道只吃这半张就好，前面七张岂不白吃了？”
						</p>
						<p>
							一份交付也一样。最后那一笔很显眼，但少了前面的草稿、提问和修改，它就不会是现在的样子。
						</p>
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
