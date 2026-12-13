import { expect, test } from "vitest";
import { validateSchemaSubset } from "../src/definitions.ts";
import { validateJsonNumbersAndDepth } from "../src/object.ts";

test("JSON object nesting accepts the limit and rejects the next level", () => {
  let atLimit = null;
  for (let depth = 0; depth < 128; depth++) atLimit = { nested: atLimit };
  expect(validateJsonNumbersAndDepth(atLimit)).toEqual({ ok: true });
  expect(validateJsonNumbersAndDepth({ nested: atLimit })).toEqual({ ok: false, reason: "depth" });
});

test("schema nesting accepts the limit and rejects the next level", () => {
  const nestedSchema = (depth) => {
    let schema = { type: "string" };
    for (let level = 0; level < depth; level++) schema = { type: "array", items: schema };
    return schema;
  };
  const nestedPropertiesSchema = (depth) => {
    let schema = { type: "string" };
    for (let level = 0; level < depth; level++)
      schema = { type: "object", properties: { nested: schema } };
    return schema;
  };

  for (const build of [nestedSchema, nestedPropertiesSchema]) {
    expect(() => validateSchemaSubset(build(64), "schema")).not.toThrow();
    expect(() => validateSchemaSubset(build(65), "schema")).toThrow(/schema nesting limit/);
  }
});
