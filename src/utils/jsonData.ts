/**
 * Plain JSON data conversion.
 *
 * @module utils/jsonData
 */

/**
 * Convert a value to the plain data that JSON can represent, exactly as a
 * `JSON.stringify` and `JSON.parse` round trip does.
 *
 * This is a conversion to JSON data, not a clone. A `Date` becomes its ISO
 * string, an object key whose value is `undefined` (or a function) is dropped,
 * `undefined` inside an array becomes `null`, and `NaN` and `Infinity` become
 * `null`. Use `structuredClone` when a faithful copy is what is needed.
 *
 * The value itself must be representable: at the top level it must not be
 * `undefined`, a function or a symbol, for which `JSON.stringify` returns
 * `undefined` and there is no JSON text to parse.
 *
 * @param value - A value `JSON.stringify` turns into JSON text
 * @returns The JSON data for the value
 * @throws {SyntaxError} When the value is `undefined`, a function or a symbol
 * @throws {TypeError} When the value contains a circular reference or a `BigInt`
 */
export function toJsonData(value: unknown): unknown {
  const json = JSON.stringify(value);
  return JSON.parse(json);
}
