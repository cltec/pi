const SCHEMA_VALUES = [
	"additionalProperties",
	"unevaluatedProperties",
	"propertyNames",
	"items",
	"additionalItems",
	"unevaluatedItems",
	"contains",
	"not",
	"if",
	"then",
	"else",
	"contentSchema",
];
const SCHEMA_ARRAYS = ["allOf", "anyOf", "oneOf", "prefixItems"];
const SCHEMA_CHILDREN = [...SCHEMA_VALUES, ...SCHEMA_ARRAYS];
const SCHEMA_MAPS = ["properties", "patternProperties", "$defs", "definitions", "dependentSchemas", "dependencies"];

/** Normalize missing object required arrays without mutating the tool schema. */
export function normalizeToolSchemaForOpenAI(
	schema: object,
	options?: { wrapRootObjectAnyOf?: boolean },
): Record<string, unknown> {
	const state = { hasReference: false };
	const result = normalizeSchema(schema, state, false) as Record<string, unknown>;
	if (
		options?.wrapRootObjectAnyOf &&
		!state.hasReference &&
		result.type === "object" &&
		Array.isArray(result.anyOf) &&
		(result.allOf === undefined ||
			(Array.isArray(result.allOf) && result.allOf.length > 0 && validAllOfEntries(result.allOf)))
	) {
		const { anyOf, ...rest } = result;
		return { ...rest, allOf: [...(result.allOf ?? []), { anyOf }] };
	}
	return result;
}

function validAllOfEntries(entries: unknown[]): boolean {
	for (const entry of entries) {
		if (typeof entry !== "boolean" && (typeof entry !== "object" || entry === null || Array.isArray(entry))) {
			return false;
		}
	}
	return true;
}

function normalizeSchema(value: unknown, state: { hasReference: boolean }, draft4: boolean): unknown {
	if (Array.isArray(value)) {
		let result = value;
		for (let i = 0; i < value.length; i++) {
			const normalized = normalizeSchema(value[i], state, draft4);
			if (normalized !== value[i]) {
				if (result === value) result = value.slice();
				result[i] = normalized;
			}
		}
		return result;
	}
	if (typeof value !== "object" || value === null) return value;
	const schema = value as Record<string, unknown>;
	if (typeof schema.$schema === "string") {
		draft4 = /^https?:\/\/json-schema\.org\/draft-04\/schema#?$/.test(schema.$schema);
	}
	if (
		Object.hasOwn(schema, "$ref") ||
		Object.hasOwn(schema, "$dynamicRef") ||
		Object.hasOwn(schema, "$recursiveRef")
	) {
		state.hasReference = true;
	}
	let result = schema;
	const set = (key: string, child: unknown) => {
		if (result === schema) result = { ...schema };
		Object.defineProperty(result, key, { value: child, enumerable: true, writable: true, configurable: true });
	};
	// Draft 4 requires a nonempty array; missing required already means all properties are optional.
	if (schema.type === "object" && (schema.required === null || (schema.required === undefined && !draft4))) {
		set("required", []);
	}
	for (const key of SCHEMA_CHILDREN) {
		if (!Object.hasOwn(schema, key)) continue;
		const child = schema[key];
		const normalized = normalizeSchema(child, state, draft4);
		if (normalized !== child) set(key, normalized);
	}
	for (const key of SCHEMA_MAPS) {
		const map = schema[key];
		if (typeof map !== "object" || map === null || Array.isArray(map)) continue;
		let normalizedMap = map as Record<string, unknown>;
		for (const [name, child] of Object.entries(map)) {
			// Array-valued dependencies are property names, not schemas.
			if (key === "dependencies" && Array.isArray(child)) continue;
			const normalized = normalizeSchema(child, state, draft4);
			if (normalized !== child) {
				if (normalizedMap === map) normalizedMap = { ...normalizedMap };
				Object.defineProperty(normalizedMap, name, {
					value: normalized,
					enumerable: true,
					writable: true,
					configurable: true,
				});
			}
		}
		if (normalizedMap !== map) set(key, normalizedMap);
	}
	return result;
}
