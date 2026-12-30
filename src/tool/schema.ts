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

/**
 * The schema with every `$ref` replaced by what it points to. Servers written in Python put
 * each nested type and each list of allowed values behind one, so without this a parameter
 * has neither a type nor fields. Below a few levels, or in a type that contains itself, only
 * its kind is kept.
 */
export function inlineRefs(schema: Node): Node {
  const follow = (ref: string): unknown =>
    ref.startsWith("#/")
      ? ref.slice(2).split("/").reduce<unknown>((node, key) => (isObject(node) ? node[key.replaceAll("~1", "/").replaceAll("~0", "~")] : undefined), schema)
      : undefined
  const walk = (value: unknown, inside: readonly string[]): unknown => {
    if (Array.isArray(value)) return value.map((one) => walk(one, inside))
    if (!isObject(value)) return value
    const { $ref: ref, ...beside } = value
    const out = Object.fromEntries(Object.entries(typeof ref === "string" ? beside : value).map(([key, one]) => [key, walk(one, inside)]))
    const target = typeof ref === "string" ? follow(ref) : undefined
    if (!isObject(target)) return out
    if (inside.includes(ref as string) || inside.length >= MAX_REFS) return { ...(target.type ? { type: target.type } : {}), ...out }
    return { ...(walk(target, [...inside, ref as string]) as Node), ...out }
  }
  const { $defs: _defs, definitions: _definitions, ...rest } = schema
  return walk(rest, []) as Node
}

const MAX_REFS = 4
const LIMITS = new Set(["minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum"])
const isObject = (value: unknown): value is Node => value !== null && typeof value === "object"
