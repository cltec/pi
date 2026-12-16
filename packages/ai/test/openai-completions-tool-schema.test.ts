import { describe, expect, it } from "vitest";
import { stream } from "../src/api/openai-completions.ts";
import type { Message, Model, Tool } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

const copilotModel: Model<"openai-completions"> = {
	id: "gemini-4-hydrogen",
	name: "test",
	api: "openai-completions",
	provider: "github-copilot",
	baseUrl: "https://example.com/v1",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 1000,
	maxTokens: 100,
};

const userMessage = { role: "user", content: "hi", timestamp: 0 } as const;
const rootUnion = {
	type: "object",
	properties: { task: { type: "string" }, query: { type: "string" } },
	anyOf: [{ required: ["task"] }, { required: ["query"] }],
};
const wrappedUnion = {
	type: "object",
	properties: rootUnion.properties,
	allOf: [{ anyOf: rootUnion.anyOf }],
};

function tool(parameters: object, strict?: "prefer" | "require"): Tool {
	return {
		name: "search",
		description: "Search",
		parameters: parameters as Tool["parameters"],
		...(strict && { constrainedSampling: { type: "json_schema", strict } }),
	};
}

async function send(model: Model<"openai-completions">, tools: Tool[], messages: Message[] = [userMessage]) {
	let body: string | undefined;
	const fetch: typeof globalThis.fetch = async (_input, init) => {
		body = String(init?.body);
		return new Response(
			'data: {"id":"test","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
			{ headers: { "content-type": "text/event-stream" } },
		);
	};
	const result = await stream(model, normalizeContext({ messages, tools }), { apiKey: "test", fetch }).result();
	return { result, request: body === undefined ? undefined : JSON.parse(body) };
}

// #7010: Copilot Gemini rejects a root object with anyOf next to type.
describe("Copilot Gemini Chat Completions tool schemas", () => {
	it.each(["gemini-4-hydrogen", "gemini-4-neon", "gemini-4-carbon"])("wraps a root object union on %s", async (id) => {
		const parameters = structuredClone(rootUnion);
		const { result, request } = await send({ ...copilotModel, id }, [tool(parameters)]);
		expect(result.stopReason).toBe("stop");
		expect(request.tools[0].function.parameters).toEqual(wrappedUnion);
		expect(parameters).toEqual(rootUnion);
	});

	it.each([
		{ ...copilotModel, provider: "other" },
		{ ...copilotModel, id: "gemini-4-neon-preview" },
	])("does not rewrite $provider/$id", async (model) => {
		const { request } = await send(model, [tool(rootUnion)]);
		expect(request.tools[0].function.parameters).toEqual(rootUnion);
	});

	it("appends to existing allOf without rewriting nested unions", async () => {
		const allOf = [{ properties: { nested: { type: "object", anyOf: rootUnion.anyOf } } }];
		const { request } = await send(copilotModel, [tool({ ...rootUnion, allOf })]);
		expect(request.tools[0].function.parameters).toEqual({
			...wrappedUnion,
			allOf: [...allOf, ...wrappedUnion.allOf],
		});
	});

	it.each(["$ref", "$dynamicRef", "$recursiveRef"])("does not move anyOf when the schema contains %s", async (key) => {
		const parameters = { ...rootUnion, properties: { linked: { [key]: "#/anyOf/0" } } };
		const { request } = await send(copilotModel, [tool(parameters)]);
		expect(request.tools[0].function.parameters).toEqual(parameters);
	});

	it("leaves malformed allOf alone", async () => {
		const parameters = { ...rootUnion, allOf: [42] };
		const { request } = await send(copilotModel, [tool(parameters)]);
		expect(request.tools[0].function.parameters).toEqual(parameters);
	});

	it("wraps tools added mid-conversation", async () => {
		const model = {
			...copilotModel,
			compat: { supportsMidConvoSystemMessages: true, supportsMidConvoToolAdditions: true },
		};
		const { request } = await send(
			model,
			[],
			[userMessage, { role: "system", content: "", toolsAdded: [tool(rootUnion)], timestamp: 1 }],
		);
		expect(request.messages[1].tools[0].function.parameters).toEqual(wrappedUnion);
	});

	it("resolves strict sampling against the wrapped schema", async () => {
		const model = { ...copilotModel, compat: { supportsStrictMode: true } };
		// These branches support strict mode before wrapping; TokenSave's bare required clauses do not.
		const branches = [{ enum: [{ task: "a" }] }, { enum: [{ task: "b" }] }];
		const parameters = {
			type: "object",
			properties: { task: { type: "string" } },
			required: ["task"],
			anyOf: branches,
		};
		const preferred = tool(parameters, "prefer");
		const control = await send({ ...model, provider: "other" }, [preferred]);
		expect(control.request.tools[0].function.strict).toBe(true);

		const { request } = await send(model, [preferred]);
		expect(request.tools[0].function.strict).toBe(false);
		expect(request.tools[0].function.parameters.allOf).toEqual([{ anyOf: branches }]);

		const rejected = await send(model, [tool(parameters, "require")]);
		expect(rejected.result.stopReason).toBe("error");
		expect(rejected.result.errorMessage).toContain("allOf schemas are unsupported");
		expect(rejected.request).toBeUndefined();
	});
});
