import { describe, expect, it } from "vitest";
import { stream } from "../src/api/openai-completions.ts";
import type { Message, Model, Tool } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

const model: Model<"openai-completions"> = {
	id: "test",
	name: "test",
	api: "openai-completions",
	provider: "test",
	baseUrl: "https://example.com/v1",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 1000,
	maxTokens: 100,
	compat: { supportsStrictMode: true },
};

async function send(tools: Tool[], requestModel = model, messages?: Message[]) {
	let body = "";
	const fetch: typeof globalThis.fetch = async (_input, init) => {
		body = String(init?.body);
		return new Response(
			'data: {"id":"test","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
			{ headers: { "content-type": "text/event-stream" } },
		);
	};
	const result = await stream(
		requestModel,
		normalizeContext({ messages: messages ?? [{ role: "user", content: "hi", timestamp: 0 }], tools }),
		{ apiKey: "test", fetch },
	).result();
	expect(result.stopReason).toBe("stop");
	return JSON.parse(body) as {
		messages: { tools?: { function: { parameters: { allOf?: object[] } } }[] }[];
		tools: Array<{
			function: {
				name: string;
				strict?: boolean;
				parameters: {
					required: string[];
					additionalProperties?: boolean;
					anyOf?: object[];
					allOf?: object[];
					properties: Record<string, { type?: string; required?: string[]; anyOf?: object[] }>;
				};
			};
		}>;
	};
}

function tool(name: string, parameters: object, strict = false): Tool {
	return {
		name,
		description: name,
		parameters: parameters as Tool["parameters"],
		...(strict ? { constrainedSampling: { type: "json_schema" as const, strict: "require" as const } } : {}),
	};
}

describe("Chat Completions tool schema normalization", () => {
	// #7010
	it.each([
		["github-copilot", "gemini-4-hydrogen", undefined, true],
		["github-copilot", "gemini-4-neon", undefined, true],
		["github-copilot", "gemini-4-carbon", undefined, true],
		["github-copilot", "gemini-4-hydrogen", false, false],
		["github-copilot", "gemini-4-neon", false, false],
		["github-copilot", "gemini-4-carbon", false, false],
		["github-copilot", "gemini-4-neon-preview", undefined, false],
		["github-copilot", "other", undefined, false],
		["other", "gemini-4-hydrogen", undefined, false],
		["other", "gemini-4-neon", undefined, false],
		["other", "gemini-4-carbon", undefined, false],
		["other", "test", true, true],
	] as const)("selects root wrapping for %s / %s override %s", async (provider, id, override, wrapped) => {
		const branches = [{ required: ["task"] }, { required: ["query"] }];
		const requestModel = {
			...model,
			provider,
			id,
			compat: { ...model.compat, ...(override === undefined ? {} : { wrapRootObjectAnyOf: override }) },
		};
		const sent = (
			await send(
				[
					tool("search", {
						type: "object",
						properties: { task: { type: "string" }, query: { type: "string" } },
						anyOf: branches,
					}),
				],
				requestModel,
			)
		).tools[0].function.parameters;
		if (wrapped) {
			expect(sent.anyOf).toBeUndefined();
			expect(sent.allOf).toEqual([{ anyOf: branches }]);
		} else {
			expect(sent.anyOf).toEqual(branches);
			expect(sent.allOf).toBeUndefined();
		}
	});
	it("wraps tools added mid-conversation", async () => {
		const branches = [{ required: ["task"] }, { required: ["query"] }];
		const added = tool("added", { type: "object", anyOf: branches });
		const requestModel = {
			...model,
			compat: {
				...model.compat,
				wrapRootObjectAnyOf: true,
				supportsMidConvoSystemMessages: true,
				supportsMidConvoToolAdditions: true,
			},
		};
		const sent = await send([], requestModel, [
			{ role: "user", content: "hi", timestamp: 1 },
			{ role: "system", content: "", toolsAdded: [added], timestamp: 2 },
		]);
		expect(sent.messages.find((message) => message.tools)?.tools?.[0].function.parameters.allOf).toEqual([
			{ anyOf: branches },
		]);
	});

	it("resolves strict sampling after wrapping a formerly compatible union", async () => {
		const branches = [{ enum: [{ task: "a" }] }, { enum: [{ task: "b" }] }];
		const parameters = {
			type: "object",
			properties: { task: { type: "string" } },
			required: ["task"],
			anyOf: branches,
		};
		const requestModel = { ...model, compat: { ...model.compat, wrapRootObjectAnyOf: true } };
		const preferred = {
			...tool("search", parameters),
			constrainedSampling: { type: "json_schema" as const, strict: "prefer" as const },
		};
		expect(
			(await send([preferred], { ...model, compat: { ...model.compat, wrapRootObjectAnyOf: false } })).tools[0]
				.function.strict,
		).toBe(true);
		expect(
			(
				await send(
					[
						tool(
							"ordinary",
							{ type: "object", properties: { task: { type: "string" } }, required: ["task"] },
							true,
						),
					],
					requestModel,
				)
			).tools[0].function.strict,
		).toBe(true);
		const sent = (await send([preferred], requestModel)).tools[0].function;
		expect(sent.strict).toBe(false);
		expect(sent.parameters.allOf).toEqual([{ anyOf: branches }]);
		let fetches = 0;
		const fetch: typeof globalThis.fetch = async () => {
			fetches++;
			throw new Error("unexpected fetch");
		};
		const result = await stream(
			requestModel,
			normalizeContext({
				messages: [{ role: "user", content: "hi", timestamp: 0 }],
				tools: [tool("search", parameters, true)],
			}),
			{ apiKey: "test", fetch },
		).result();
		expect(result.stopReason).toBe("error");
		expect(fetches).toBe(0);
	});

	// #7010
	it("serializes missing and null required arrays without changing existing required", async () => {
		const tools = [
			tool("optional", { type: "object", properties: { hint: { type: "string" } } }),
			tool("existing", { type: "object", properties: { path: { type: "string" } }, required: ["path"] }),
			tool("nested", {
				type: "object",
				properties: { options: { type: "object", properties: {}, required: null } },
			}),
		];
		const snapshot = structuredClone(tools);
		const sent = await send(tools);
		expect(sent.tools[0].function.parameters.required).toEqual([]);
		expect(sent.tools[1].function.parameters.required).toEqual(["path"]);
		expect(sent.tools[2].function.parameters.properties.options.required).toEqual([]);
		expect(tools).toEqual(snapshot);
	});

	it("preserves optional Draft 4 objects in serialized requests while normalizing modern schemas", async () => {
		const legacy = {
			$schema: "http://json-schema.org/draft-04/schema#",
			type: "object",
			properties: { nested: { type: "object", properties: { hint: { type: "string" } } } },
		};
		const modern = {
			$schema: "https://json-schema.org/draft/2020-12/schema",
			type: "object",
			properties: { nested: { type: "object" } },
		};
		const sent = await send([tool("legacy", legacy), tool("modern", modern)]);
		expect(sent.tools[0].function.parameters).toEqual(legacy);
		expect(sent.tools[1].function.parameters).toEqual({
			...modern,
			required: [],
			properties: { nested: { type: "object", required: [] } },
		});
	});

	it.each([undefined, null])("keeps strict resolution for Draft 4 required %s", async (required) => {
		const sent = (
			await send([
				tool(
					"strict",
					{
						$schema: "http://json-schema.org/draft-04/schema#",
						type: "object",
						properties: { hint: { type: "string" } },
						...(required === null ? { required } : {}),
					},
					true,
				),
			])
		).tools[0].function;
		expect(sent.strict).toBe(true);
		expect(sent.parameters.required).toEqual(["hint"]);
	});

	it.each([undefined, null])("normalizes required %s before strict resolution", async (required) => {
		const parameters = {
			type: "object",
			properties: { hint: { type: "string" } },
			...(required === null ? { required } : {}),
		};
		const sent = (await send([tool("strict", parameters, true)])).tools[0].function;
		expect(sent.strict).toBe(true);
		expect(sent.parameters.required).toEqual(["hint"]);
		expect(sent.parameters.properties.hint.anyOf).toEqual([{ type: "string" }, { type: "null" }]);
		expect(sent.parameters.additionalProperties).toBe(false);
	});

	it("strictly requires both properties and makes only the optional one nullable", async () => {
		const sent = (
			await send([
				tool(
					"strict",
					{
						type: "object",
						properties: { path: { type: "string" }, hint: { type: "string" } },
						required: ["path"],
					},
					true,
				),
			])
		).tools[0].function;
		expect(sent.strict).toBe(true);
		expect(sent.parameters.required).toEqual(["path", "hint"]);
		expect(sent.parameters.properties.path).toEqual({ type: "string" });
		expect(sent.parameters.properties.hint.anyOf).toEqual([{ type: "string" }, { type: "null" }]);
		expect(sent.parameters.additionalProperties).toBe(false);
	});
});
