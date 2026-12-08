/* oxlint-disable anti-slop/no-unknown-parameters -- SAFETY: Tests feed arbitrary JSON arguments to the helper under test. */
import { Type, type TSchema } from "typebox";
import { describe, expect, test } from "vite-plus/test";
import { omitNullOptionalArguments } from "../src/null-optional-arguments.js";

const Point = Type.Object({ x: Type.Integer(), label: Type.Optional(Type.String()) });

interface Case {
  readonly name: string;
  readonly schema: TSchema;
  readonly input: unknown;
  readonly expected: unknown;
}

const cases: readonly Case[] = [
  {
    name: "drops null optional properties while keeping null required, nullable, and unknown ones",
    schema: Type.Object({
      path: Type.String(),
      note: Type.Optional(Type.String()),
      description: Type.Optional(Type.Union([Type.String(), Type.Null()])),
      value: Type.Optional(Type.Unknown()),
    }),
    input: { path: null, note: null, description: null, value: null },
    expected: { path: null, description: null, value: null },
  },
  {
    name: "keeps null when a property schema has an unresolvable $ref",
    // SAFETY: A JSON Schema with a dangling reference, which TypeBox's builders cannot express.
    schema: { type: "object", properties: { link: { $ref: "#/$defs/Missing" } } } as TSchema,
    input: { link: null },
    expected: { link: null },
  },
  {
    name: "recurses into array and tuple items",
    schema: Type.Object({
      points: Type.Array(Point),
      pair: Type.Tuple([Point, Point]),
    }),
    input: {
      points: [
        { x: 1, label: null },
        { x: 2, label: "b" },
      ],
      pair: [{ x: 1, label: null }, { x: 2 }],
    },
    expected: {
      points: [{ x: 1 }, { x: 2, label: "b" }],
      pair: [{ x: 1 }, { x: 2 }],
    },
  },
  {
    name: "normalizes the matching union branch and leaves already-valid union branches alone",
    schema: Type.Object({
      target: Type.Union([
        Type.Object({
          kind: Type.Literal("file"),
          path: Type.String(),
          range: Type.Optional(Type.String()),
        }),
        Type.Object({ kind: Type.Literal("url"), url: Type.String() }),
      ]),
      nullableBranch: Type.Union([
        Type.Object({ note: Type.Union([Type.String(), Type.Null()]) }),
        Type.Object({ note: Type.Optional(Type.String()) }),
      ]),
    }),
    input: { target: { kind: "file", path: "a", range: null }, nullableBranch: { note: null } },
    expected: { target: { kind: "file", path: "a" }, nullableBranch: { note: null } },
  },
  {
    name: "does not rewrite record entries and applies every allOf member",
    schema: Type.Intersect([
      Type.Object({
        a: Type.Optional(Type.String()),
        flags: Type.Optional(Type.Record(Type.String(), Type.String())),
      }),
      Type.Object({ b: Type.Optional(Type.Integer()) }),
    ]),
    input: { a: null, b: null, flags: { x: null } },
    expected: { flags: { x: null } },
  },
];

describe("omitNullOptionalArguments", () => {
  test.each(cases)("$name", ({ schema, input, expected }) => {
    const snapshot = structuredClone(input);
    expect(omitNullOptionalArguments(schema, input)).toEqual(expected);
    expect(input).toEqual(snapshot);
  });

  test("returns the same reference when nothing changes", () => {
    const schema = Type.Object({ path: Type.String(), note: Type.Optional(Type.String()) });
    const input = { path: "a", note: "n" };
    expect(omitNullOptionalArguments(schema, input)).toBe(input);
  });
});
