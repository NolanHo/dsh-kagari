/**
 * Shared test helper mirroring DSH 0.2.2-rc.5 `createSuccessResult()` checks:
 * 1. Lossless JSON validation (no own `undefined`, `-0`, `NaN`, `Infinity`, symbols, or non-plain prototypes).
 * 2. Strict `output.schema` validation (including `additionalProperties: false`, `oneOf`, `enum`, `const`, `integer`).
 * 3. `structuredClone` + `deepFreeze` before invoking `output.render(args, value)` and optional
 *    `output.presentationMeta(args, value)`, catching `WeakMap` metadata keyed on the raw return value.
 */
import assert from "node:assert/strict";

function isPlainRecord(value) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isJsonNumber(value) {
  return typeof value === "number" && Number.isFinite(value) && !Object.is(value, -0);
}

/**
 * Assert that `value` is lossless JSON per DSH `snapshotJsonValue()`.
 * @param {unknown} value
 * @param {string} [path]
 */
export function assertLosslessJson(value, path = "value") {
  const walk = (node, currentPath, ancestors) => {
    if (node === null || typeof node === "boolean" || typeof node === "string") return;
    if (typeof node === "number") {
      assert.ok(
        isJsonNumber(node),
        `${currentPath} must be a finite JSON number (not NaN/Infinity/-0), got ${Object.is(node, -0) ? "-0" : String(node)}`,
      );
      return;
    }
    assert.ok(
      typeof node === "object" && node !== null,
      `${currentPath} must be lossless JSON, got ${typeof node}`,
    );
    assert.ok(!ancestors.has(node), `${currentPath} contains a circular reference`);
    ancestors.add(node);
    try {
      if (Array.isArray(node)) {
        assert.equal(
          Object.getPrototypeOf(node),
          Array.prototype,
          `${currentPath} must be a plain Array`,
        );
        assert.equal(
          Reflect.ownKeys(node).length,
          node.length + 1,
          `${currentPath} must be a dense Array with no extra keys`,
        );
        for (let i = 0; i < node.length; i += 1) {
          assert.ok(Object.hasOwn(node, i), `${currentPath}[${i}] is a sparse hole`);
          walk(node[i], `${currentPath}[${i}]`, ancestors);
        }
        return;
      }
      assert.ok(isPlainRecord(node), `${currentPath} must be a plain JSON object`);
      for (const key of Reflect.ownKeys(node)) {
        assert.equal(typeof key, "string", `${currentPath} has non-string own key ${String(key)}`);
        const propName = String(key);
        assert.ok(
          Object.prototype.propertyIsEnumerable.call(node, propName),
          `${currentPath}.${propName} must be enumerable`,
        );
        walk(node[propName], `${currentPath}.${propName}`, ancestors);
      }
    } finally {
      ancestors.delete(node);
    }
  };
  walk(value, path, new Set());
}

/**
 * Validate `value` against DSH's enforced JSON Schema subset.
 * @param {Record<string, unknown>} schema
 * @param {unknown} value
 * @param {string} [path]
 * @returns {string[]}
 */
export function validateJsonSchema(schema, value, path = "value") {
  if (schema === null || typeof schema !== "object") {
    return [`${path}: schema must be an object`];
  }
  if (Array.isArray(schema.oneOf)) {
    let matches = 0;
    for (const branch of schema.oneOf) {
      if (validateJsonSchema(branch, value, path).length === 0) matches += 1;
    }
    return matches === 1
      ? []
      : [`"${path}" must match exactly one oneOf branch (matched ${matches})`];
  }
  if (schema.type === undefined) return [];
  const checkScalar = () => {
    if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
      return [`"${path}" must be one of ${JSON.stringify(schema.enum)}`];
    }
    if (Object.hasOwn(schema, "const") && value !== schema.const) {
      return [`"${path}" must be ${JSON.stringify(schema.const)}`];
    }
    return [];
  };
  switch (schema.type) {
    case "object": {
      if (!isPlainRecord(value)) return [`"${path}" must be an object`];
      const properties = schema.properties ?? {};
      const violations = [];
      for (const key of schema.required ?? []) {
        if (!Object.hasOwn(value, key) || value[key] === undefined) {
          violations.push(`missing required property "${path}.${key}"`);
        }
      }
      for (const [key, childSchema] of Object.entries(properties)) {
        if (!Object.hasOwn(value, key) || value[key] === undefined) continue;
        violations.push(...validateJsonSchema(childSchema, value[key], `${path}.${key}`));
      }
      if (schema.additionalProperties === false) {
        for (const key of Object.keys(value)) {
          if (!Object.hasOwn(properties, key)) {
            violations.push(
              `"${path}.${key}" is not a declared property (additionalProperties: false)`,
            );
          }
        }
      }
      return violations;
    }
    case "array": {
      if (!Array.isArray(value)) return [`"${path}" must be an array`];
      if (schema.items === undefined) return [];
      const violations = [];
      for (let i = 0; i < value.length; i += 1) {
        violations.push(...validateJsonSchema(schema.items, value[i], `${path}[${i}]`));
      }
      return violations;
    }
    case "string":
      return typeof value === "string" ? checkScalar() : [`"${path}" must be a string`];
    case "number":
      return isJsonNumber(value) ? checkScalar() : [`"${path}" must be a finite JSON number`];
    case "integer":
      return isJsonNumber(value) && Number.isInteger(value)
        ? checkScalar()
        : [`"${path}" must be an integer`];
    case "boolean":
      return typeof value === "boolean" ? checkScalar() : [`"${path}" must be a boolean`];
    case "null":
      return value === null ? checkScalar() : [`"${path}" must be null`];
    default:
      return [`"${path}" has unsupported schema type "${JSON.stringify(schema.type)}"`];
  }
}

function deepFreeze(value) {
  if (value === null || typeof value !== "object") return value;
  Object.freeze(value);
  for (const key of Object.keys(value)) {
    deepFreeze(value[key]);
  }
  return value;
}

/**
 * Run the full DSH `createSuccessResult()` contract check on one tool output:
 * lossless JSON, schema validation, deep-clone + deep-freeze, `output.render`,
 * and optional `output.presentationMeta`.
 * @param {object} tool - registered tool definition.
 * @param {unknown} args - tool arguments passed to `execute`.
 * @param {unknown} value - value returned by `tool.execute`.
 */
export function assertToolOutputContract(tool, args, value) {
  const label = tool?.name ?? "tool";
  assertLosslessJson(value, `${label}.value`);
  const violations = validateJsonSchema(tool.output.schema, value, `${label}.value`);
  assert.deepEqual(violations, [], `${label} output schema violations: ${violations.join("; ")}`);
  const detached = deepFreeze(structuredClone(value));
  const content = tool.output.render(args, detached);
  assertLosslessJson(content, `${label}.content`);
  let meta;
  if (typeof tool.output.presentationMeta === "function") {
    meta = tool.output.presentationMeta(args, detached);
    assertLosslessJson(meta, `${label}.meta`);
  }
  return { value: detached, content, meta };
}
