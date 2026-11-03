import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { runInNewContext } from "node:vm";
import { transformTelegramCodec } from "../build/teleproto-codec.mjs";

test("Worker codec matches teleproto for flags, primitive fields, vectors and copying without code generation", () => {
  const require = createRequire(import.meta.url);
  const path = join(dirname(require.resolve("teleproto")), "tl/runtime/fieldCodec.js");
  const original = require(path);
  const adapted = { exports: {} };
  const code = transformTelegramCodec(readFileSync(path, "utf8"));
  runInNewContext(code, { module: adapted, exports: adapted.exports, require: createRequire(path), Buffer,
    Function: function () { throw new Error("Dynamic code generation is forbidden"); } });
  const fields = [
    { name: "flags", type: "int", isFlagsIndicator: true },
    { name: "public", type: "true", isFlag: true, flagField: 0, flagBit: 0 },
    { name: "title", type: "string", isFlag: true, flagField: 0, flagBit: 1 },
    { name: "items", type: "int", isVector: true, useVectorId: true },
    { name: "count", type: "long" },
  ];
  for (const flags of [0, 1, 2, 3]) {
    const makeReader = () => {
      const ints = [flags, 0x1cb5c415, 2, 11, 12];
      return { readInt: () => ints.shift(), tgReadString: () => "title", readLong: () => 123n };
    };
    const expected = {}, actual = {};
    original.compileFieldsReader({}, fields)(makeReader(), expected);
    adapted.exports.compileFieldsReader({}, fields)(makeReader(), actual);
    assert.equal(JSON.stringify(actual, (_, v) => typeof v === "bigint" ? String(v) : v), JSON.stringify(expected, (_, v) => typeof v === "bigint" ? String(v) : v));
    const copy = {};
    adapted.exports.compileFieldsCopier(fields)(copy, actual);
    assert.deepEqual(copy, actual);
  }
});
