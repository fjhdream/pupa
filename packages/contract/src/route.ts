import { z } from "zod";

export type Method = "GET" | "POST" | "PUT" | "DELETE";

// Who may call a route: anyone, a signed-in person, or a machine with its
// token.
export type Access = "public" | "session" | "machine";

export const noParams = z.object({});
const noReply = z.null();

export type Route<
	Params extends z.ZodType = z.ZodType,
	Body extends z.ZodType | undefined = z.ZodType | undefined,
	Reply extends z.ZodType = z.ZodType,
> = {
	readonly method: Method;
	readonly pattern: `/api/${string}`;
	readonly access: Access;
	readonly params: Params;
	readonly body: Body;
	// For an event stream, the schema of one frame.
	readonly reply: Reply;
	readonly stream: boolean;
};

export type AnyRoute = Route<z.ZodType, z.ZodType | undefined, z.ZodType>;

export const route = <
	Params extends z.ZodType = typeof noParams,
	Body extends z.ZodType | undefined = undefined,
	Reply extends z.ZodType = typeof noReply,
>(spec: {
	method: Method;
	pattern: `/api/${string}`;
	access: Access;
	params?: Params;
	body?: Body;
	reply?: Reply;
	stream?: boolean;
}): Route<Params, Body, Reply> =>
	({
		params: noParams,
		body: undefined,
		reply: noReply,
		stream: false,
		...spec,
	}) as Route<Params, Body, Reply>;

type ParamsArgument<Params extends z.ZodType> =
	Record<never, never> extends z.input<Params>
		? [params?: z.input<Params>]
		: [params: z.input<Params>];

export const fillPattern = (pattern: string, params: unknown): string =>
	pattern.replace(/:(\w+)/g, (_, name: string) => {
		const value = (params as Readonly<Record<string, unknown>> | undefined)?.[
			name
		];
		if (typeof value !== "string" || value === "") {
			throw new Error(`${pattern} needs a value for :${name}.`);
		}
		return encodeURIComponent(value);
	});

export const pathOf = <Params extends z.ZodType>(
	route: Route<Params, z.ZodType | undefined, z.ZodType>,
	...[params]: ParamsArgument<Params>
): string => fillPattern(route.pattern, params);

export type ParamsOf<R extends AnyRoute> = z.input<R["params"]>;
export type BodyOf<R extends AnyRoute> = z.input<NonNullable<R["body"]>>;
export type ReplyOf<R extends AnyRoute> = z.output<R["reply"]>;
