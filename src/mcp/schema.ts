/**
 * Tool schemas for servers that turn them into a grammar (llama.cpp and the like).
 *
 * Those know a part of JSON Schema only, and one keyword they can't translate fails **every**
 * request, not the one tool: a `pattern` without ^…$, a `format` they never heard of, a
 * `maxLength` of a million that becomes a million grammar rules. So these keywords go, and
 * what they said goes into the description, where the model can still read it. The server
 * checks its arguments itself anyway.
 */
type Json = Record<string, unknown>

/** Up to here a length is worth a grammar rule. llama.cpp refuses repetitions of about 2000 */
const MAX_REPEAT = 1_000
/** Keywords whose value is a map of name → schema, so a property called "pattern" is no keyword */
const MAPS = new Set(["properties", "patternProperties", "$defs", "definitions", "dependentSchemas"])
/** Data, not schemas */
const DATA = new Set(["enum", "const", "default", "examples", "required"])

export function plainSchema(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(plainSchema)
  if (schema === null || typeof schema !== "object") return schema
  const out: Json = {}, hints: string[] = []
  for (const [key, value] of Object.entries(schema as Json)) {
    if (key === "pattern" || key === "format") {
      if (typeof value === "string" && value.length <= 100) hints.push(`${key}: ${value}`)
    } else if ((key === "maxLength" || key === "minLength" || key === "maxItems" || key === "minItems") && typeof value === "number" && value > MAX_REPEAT) {
      hints.push(`${key}: ${value}`)
    } else if (MAPS.has(key) && value !== null && typeof value === "object" && !Array.isArray(value)) {
      out[key] = Object.fromEntries(Object.entries(value).map(([name, one]) => [name, plainSchema(one)]))
    } else {
      out[key] = DATA.has(key) ? value : plainSchema(value)
    }
  }
  if (hints.length > 0) out["description"] = [typeof out["description"] === "string" ? out["description"] : "", `(${hints.join(", ")})`].filter(Boolean).join(" ")
  return out
}

/**
 * What every provider wants at the top: an object with properties. Servers with tools that
 * take no arguments send `{}` or nothing. Untouched if it is fine already.
 */
export function objectSchema(schema: unknown): unknown {
  if (schema === null || typeof schema !== "object" || Array.isArray(schema)) return { type: "object", properties: {} }
  const { type, properties } = schema as Json
  return type === "object" && properties !== undefined ? schema : { ...schema, type: "object", properties: properties ?? {} }
}
