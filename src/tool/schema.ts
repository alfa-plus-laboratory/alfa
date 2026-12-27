/**
 * The JSON Schema of a tool's parameters as it goes to the model.
 *
 * It is sent with every request, so it holds only what helps to write a call. `$schema`,
 * `additionalProperties` and the bounds of a safe integer say nothing to a model, and cost a
 * tenth of all the tool texts. Nothing is lost by leaving them out: arguments are checked
 * with the zod schema itself.
 */
import { z, type ZodType } from "zod"

type Node = Record<string, unknown>

export function toolSchema(parameters: ZodType, options: { bounds?: boolean } = {}): Node {
  return trimSchema(z.toJSONSchema(parameters, { io: "input", unrepresentable: "any" }), options)
}

/** @param bounds false also drops minimum and maximum, for a small window */
export function trimSchema(schema: unknown, options: { bounds?: boolean } = {}): Node {
  return clean(schema, options.bounds !== false) as Node
}

function clean(value: unknown, bounds: boolean, isPropertyMap = false): unknown {
  if (Array.isArray(value)) return value.map((one) => clean(one, bounds))
  if (value === null || typeof value !== "object") return value
  const out: Node = {}
  for (const [key, one] of Object.entries(value)) {
    // A parameter may be called "minimum" too
    if (!isPropertyMap) {
      if (key === "$schema" || (key === "additionalProperties" && (one === false || (isObject(one) && Object.keys(one).length === 0)))) continue
      if (LIMITS.has(key) && (!bounds || Math.abs(Number(one)) >= Number.MAX_SAFE_INTEGER)) continue
    }
    out[key] = clean(one, bounds, !isPropertyMap && (key === "properties" || key === "$defs"))
  }
  return out
}

const LIMITS = new Set(["minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum"])
const isObject = (value: unknown): value is Node => value !== null && typeof value === "object"
