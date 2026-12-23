import {
	Children,
	type ComponentType,
	type CSSProperties,
	cloneElement,
	createElement,
	type FunctionComponent,
	isValidElement,
	type PureComponent,
	type ReactElement,
	type ReactNode,
} from "react";
import { MessageImages } from "../src/features/attachments/MessageImages.tsx";
import {
	ArtifactTimelineCard,
	Download,
} from "../src/features/deliverables/ArtifactPanel.tsx";
import { ArtifactProof } from "../src/features/deliverables/ArtifactProof.tsx";
import sprite from "../src/icons.svg?raw";
import story from "../src/public/seven-and-a-half.webp?no-inline";
import wordmark from "../src/pupa.svg?raw";
import { Time } from "../src/Time.tsx";
import { at, ids } from "./samples.ts";

// Elyx renders a component without a browser or the app's server around it.
// adapted() goes through what a component renders and fills in what that costs:
//
// - <use> of another file and CSS masks aren't drawn, so the icons and the Pupa
//   wordmark are drawn in place, from the same SVG files.
// - An SVG fill or stroke attribute doesn't read a variable, so the avatars get
//   theirs as a style.
// - showModal() does nothing, so a <dialog> renders open. Every dialog in the
//   product opens as it mounts.
// - Images of the site's public folder have no server, so they load by file.
// - A component just placed in a design has no date or delivery yet, and some
//   throw without one, so those get a sample.
//
// Only RenderRoot.tsx uses this, so the product never loads it.

const needsDelivery = new Set<unknown>([
	ArtifactProof,
	ArtifactTimelineCard,
	Download,
	MessageImages,
]);
const publicImages: Record<string, string> = {
	"/seven-and-a-half.webp": story,
};

interface Shape {
	tag: string;
	props: Record<string, string>;
	children: Shape[];
}

function propName(name: string) {
	return name === "class"
		? "className"
		: name.replace(/-(\w)/g, (_, letter: string) => letter.toUpperCase());
}

function parse(svg: string): Shape {
	const top: Shape = { tag: "g", props: {}, children: [] };
	const open = [top];
	for (const [, close, tag = "", attributes = "", empty] of svg.matchAll(
		/<(\/?)([a-z]\w*)((?:\s+[\w:-]+="[^"]*")*)\s*(\/?)>/gi,
	)) {
		if (close) {
			open.pop();
			continue;
		}
		const shape: Shape = { tag, props: {}, children: [] };
		for (const [, name = "", value = ""] of attributes.matchAll(
			/([\w:-]+)="([^"]*)"/g,
		)) {
			if (name !== "xmlns") shape.props[propName(name)] = value;
		}
		open.at(-1)?.children.push(shape);
		if (!empty) open.push(shape);
	}
	return top;
}

function index(shape: Shape, byId = new Map<string, Shape>()) {
	if (shape.props.id) byId.set(shape.props.id, shape);
	for (const child of shape.children) {
		index(child, byId);
	}
	return byId;
}

function draw(shape: Shape, key?: number): ReactNode {
	return shape.tag === "title"
		? null
		: createElement(
				shape.tag,
				{ ...shape.props, key },
				...shape.children.map(draw),
			);
}

const drawings = index(parse(sprite));
const wordmarkShape = parse(wordmark).children[0];
const wordmarkClasses = new Set(["brand-mark", "notice-mark"]);

interface Props {
	at?: string;
	children?: ReactNode;
	className?: string;
	deliveryId?: string;
	fill?: string;
	height?: string;
	href?: string;
	open?: boolean;
	src?: string;
	stroke?: string;
	style?: CSSProperties;
}
type AnyComponent = FunctionComponent<Props>;
interface Wrapped {
	$$typeof?: symbol;
	type?: unknown;
	render?: AnyComponent;
}

const memoType = Symbol.for("react.memo");
const forwardRefType = Symbol.for("react.forward_ref");
const drawn = new WeakMap<object, ComponentType<Props>>();

function drawnClass(type: new (props: Props) => PureComponent<Props>) {
	return class extends type {
		override render() {
			return adapted(super.render());
		}
	};
}

// The same component, with the drawings put into its output.
function drawnComponent(type: unknown): ComponentType<Props> | null {
	if (typeof type === "object" && type !== null) {
		const { $$typeof, type: inner, render } = type as Wrapped;
		if ($$typeof === memoType) return drawnComponent(inner);
		if ($$typeof !== forwardRefType || !render) return null;
		return drawnComponent(render);
	}
	if (typeof type !== "function") return null;
	const known = drawn.get(type);
	if (known) return known;
	const component = type.prototype?.isReactComponent
		? drawnClass(type as new (props: Props) => PureComponent<Props>)
		: (props: Props) => adapted((type as AnyComponent)(props) as ReactNode);
	drawn.set(type, component);
	return component;
}

function readsVariable(paint: unknown) {
	return typeof paint === "string" && paint.startsWith("var(");
}

function paintInStyle(element: ReactElement<Props>) {
	const { fill, stroke, style } = element.props;
	if (typeof element.type !== "string") return element;
	if (!readsVariable(fill) && !readsVariable(stroke)) return element;
	return cloneElement(element, {
		style: {
			...(readsVariable(fill) && { fill }),
			...(readsVariable(stroke) && { stroke }),
			...style,
		},
	});
}

function drawElement(source: ReactElement<Props>): ReactNode {
	const element = paintInStyle(source);
	const { type, props, key } = element;
	if (type === "use") {
		const shape = drawings.get(props.href?.split("#")[1] ?? "");
		return shape
			? createElement("g", { className: props.className, key }, draw(shape))
			: element;
	}
	if (wordmarkClasses.has(props.className ?? "") && wordmarkShape) {
		return cloneElement(element, undefined, draw(wordmarkShape));
	}
	if (type === "img" && props.src && publicImages[props.src]) {
		// Elyx reads the height attribute even where the CSS says auto.
		return cloneElement(element, {
			src: publicImages[props.src],
			height: undefined,
		});
	}
	if (type === "dialog") {
		return cloneElement(element, { open: true }, adapted(props.children));
	}
	if (type === Time && Number.isNaN(Date.parse(props.at ?? ""))) {
		return cloneElement(element, { at: at("09:30:00") });
	}
	if (needsDelivery.has(type) && !props.deliveryId) {
		return adapted(cloneElement(element, { deliveryId: ids.delivery() }));
	}
	const component = drawnComponent(type);
	if (component) return createElement(component, { ...props, key });
	if (props.children === undefined || typeof props.children === "function") {
		return element;
	}
	return cloneElement(element, undefined, adapted(props.children));
}

export function adapted(node: ReactNode): ReactNode {
	if (Array.isArray(node)) return Children.map(node, adapted);
	return isValidElement<Props>(node) ? drawElement(node) : node;
}
