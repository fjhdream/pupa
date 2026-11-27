const room =
	"M24 12H76Q90 12 90 26V66Q90 80 76 80H48L24 94V80Q10 80 10 66V26Q10 12 24 12ZM44 45A10 10 0 1 0 24 45A10 10 0 1 0 44 45ZM57 35Q54 35 54 38V52Q54 55 57 55H71Q74 55 74 52V38Q74 35 71 35Z";

export const BrandMark = ({
	label,
	className = "brand-mark",
}: {
	label?: string;
	className?: string;
}) => (
	<svg
		className={className}
		viewBox="0 0 100 100"
		fill="currentColor"
		role={label === undefined ? undefined : "img"}
		aria-hidden={label === undefined ? true : undefined}
		aria-label={label}
	>
		<path fillRule="evenodd" d={room} />
	</svg>
);
