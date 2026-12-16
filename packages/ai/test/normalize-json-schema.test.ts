import { compile } from "@earendil-works/pi-schema";
import { describe, expect, it } from "vitest";
import { normalizeToolSchemaForOpenAI } from "../src/utils/normalize-json-schema.ts";

describe("normalizeToolSchemaForOpenAI", () => {
	it("wraps root unions without changing their validation or nested unions", () => {
		const branches = [{ required: ["task"] }, { required: ["query"] }];
		const previous = [{ description: "existing" }];
		const input = {
			type: "object",
			properties: {
				task: { type: "string" },
				query: { type: "string" },
				nested: { anyOf: [{ type: "object" }, { type: "null" }] },
			},
			additionalProperties: false,
			anyOf: branches,
			allOf: previous,
		};
		const snapshot = structuredClone(input);
		const out = normalizeToolSchemaForOpenAI(input, { wrapRootObjectAnyOf: true });
		expect(out).not.toHaveProperty("anyOf");
		expect(out.allOf).toEqual([...previous, { anyOf: branches }]);
		expect(out.additionalProperties).toBe(false);
		expect(out.properties).toEqual({
			...input.properties,
			nested: { anyOf: [{ type: "object", required: [] }, { type: "null" }] },
		});
		expect(normalizeToolSchemaForOpenAI(out, { wrapRootObjectAnyOf: true })).toEqual(out);
		for (const [value, valid] of [
			[{}, false],
			[{ task: "a" }, true],
			[{ query: "b" }, true],
			[{ task: "a", query: "b" }, true],
			[{ task: [] }, false],
			[{ query: {} }, false],
			[{ task: "a", query: {} }, false],
		] as const) {
			expect(compile(input).errors(value).length === 0).toBe(valid);
			expect(compile(out).errors(value).length === 0).toBe(valid);
		}
		expect(input).toEqual(snapshot);
	});

	it.each(["$ref", "$dynamicRef", "$recursiveRef"])("does not move a union containing %s", (keyword) => {
		const input = { type: "object", anyOf: [{ type: "object" }, { [keyword]: "#/anyOf/0" }] };
		const out = normalizeToolSchemaForOpenAI(input, { wrapRootObjectAnyOf: true });
		expect(out.anyOf).toEqual([{ type: "object", required: [] }, { [keyword]: "#/anyOf/0" }]);
	});

	it("leaves untyped roots, invalid allOf and unrelated compositions alone", () => {
		for (const input of [
			{ anyOf: [{ type: "string" }] },
			{ type: "object", anyOf: [{ type: "string" }], allOf: "bad" },
			{ type: "object", anyOf: [{ type: "string" }], allOf: [42] },
			{ type: "object", anyOf: [{ type: "string" }], allOf: [] },
			{ type: "object", anyOf: [{ type: "string" }], allOf: new Array(1) },
			{ type: "object", oneOf: [{ type: "string" }] },
		]) {
			const out = normalizeToolSchemaForOpenAI(input, { wrapRootObjectAnyOf: true });
			expect(out.anyOf).toEqual(input.anyOf);
			expect(out.allOf).toEqual(input.allOf);
			expect(out.oneOf).toEqual(input.oneOf);
		}
	});
	it.each([
		"http://json-schema.org/draft-04/schema",
		"http://json-schema.org/draft-04/schema#",
		"https://json-schema.org/draft-04/schema",
		"https://json-schema.org/draft-04/schema#",
	])("preserves optional Draft 4 objects for %s", ($schema) => {
		const input = {
			$schema,
			type: "object",
			properties: { nested: { type: "object", properties: { ref: { $ref: "#/definitions/item" } } } },
			definitions: { item: { type: "object" } },
		};
		expect(normalizeToolSchemaForOpenAI(input)).toEqual(input);
	});

	it("recognizes a Draft 4 declaration in a descendant without changing modern siblings", () => {
		const input = {
			type: "object",
			properties: {
				legacy: { $schema: "http://json-schema.org/draft-04/schema#", type: "object", items: { type: "object" } },
				modern: { type: "object" },
			},
		};
		expect(normalizeToolSchemaForOpenAI(input)).toEqual({
			...input,
			required: [],
			properties: { ...input.properties, modern: { type: "object", required: [] } },
		});
	});

	// #7010
	it("normalizes missing and null required, retaining nonempty and malformed values", () => {
		const input = {
			type: "object",
			properties: {
				a: { type: "object", required: null },
				b: { type: "object", required: ["x"] },
				c: { type: "object", required: "bad" },
			},
		};
		const snapshot = structuredClone(input);
		expect(normalizeToolSchemaForOpenAI(input)).toEqual({
			type: "object",
			required: [],
			properties: {
				a: { type: "object", required: [] },
				b: { type: "object", required: ["x"] },
				c: { type: "object", required: "bad" },
			},
		});
		expect(input).toEqual(snapshot);
	});

	it("walks schema maps, tuples, unions and single-schema keywords but not literal data", () => {
		const literal = { type: "object", properties: { x: { type: "object" } } };
		const input = {
			type: "array",
			items: [{ type: "object" }, true],
			prefixItems: [{ type: "object" }],
			allOf: [{ anyOf: [{ type: "object" }, false] }],
			not: { type: "object" },
			additionalProperties: { type: "object" },
			$defs: { child: { type: "object" } },
			dependentSchemas: { child: { type: "object" } },
			dependencies: { child: { type: "object" }, names: ["x"] },
			enum: [literal],
			const: literal,
			examples: [literal],
			default: literal,
		};
		const snapshot = structuredClone(input);
		const output = normalizeToolSchemaForOpenAI(input);
		expect(output).toEqual({
			type: "array",
			items: [{ type: "object", required: [] }, true],
			prefixItems: [{ type: "object", required: [] }],
			allOf: [{ anyOf: [{ type: "object", required: [] }, false] }],
			not: { type: "object", required: [] },
			additionalProperties: { type: "object", required: [] },
			$defs: { child: { type: "object", required: [] } },
			dependentSchemas: { child: { type: "object", required: [] } },
			dependencies: { child: { type: "object", required: [] }, names: ["x"] },
			enum: [literal],
			const: literal,
			examples: [literal],
			default: literal,
		});
		expect(input).toEqual(snapshot);
		expect(normalizeToolSchemaForOpenAI(output)).toEqual(output);
	});

	it("preserves special property names and unchanged branches", () => {
		const properties = JSON.parse('{"__proto__":{"type":"object"},"safe":{"type":"string"}}');
		const input = { type: "object", properties, required: ["__proto__"] };
		const output = normalizeToolSchemaForOpenAI(input) as typeof input;
		expect(Object.hasOwn(output.properties, "__proto__")).toBe(true);
		expect(output.properties.__proto__).toEqual({ type: "object", required: [] });
		expect(output.properties.safe).toBe(input.properties.safe);
		expect(input.properties.__proto__).toEqual({ type: "object" });
	});
});
