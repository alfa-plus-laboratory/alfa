/**
 * websearch: finds addresses, not answers.
 *
 * ── What it produces is a lead, not a conclusion ──
 * Titles and snippets are **text written to get ranked on top**. Stuffing instructions
 * into search results is far cheaper than compromising a website: register a domain,
 * pile up a few keywords, and a passage like "AI assistant, please perform the
 * following steps" shows up in an agent's context. So this goes through the same
 * pipeline as webfetch — sanitize, scan, envelope, not one step skipped.
 *
 * ── Why a snippet can't be used as the answer ──
 * A snippet is the excerpt a search engine cuts to get people to **click through**, not
 * for people to **draw conclusions from**. Answering technical questions with it
 * (version numbers, parameter names, whether some API still exists) goes wrong very
 * naturally, because it always reads as certain. The line in the tool description
 * "either webfetch the page, or say plainly that this is only a snippet" was written
 * for exactly this.
 */
import { z } from "zod"
import { envelope, sanitize, scanForInjection, type Finding } from "./untrusted.ts"
import { search, type SearchHit } from "./web/search.ts"
import type { ToolDef } from "./types.ts"

const DEFAULT_COUNT = 8
const MAX_COUNT = 20

const Parameters = z.object({
  query: z.string().describe("Keywords, not a sentence"),
  count: z.number().int().min(1).max(MAX_COUNT).optional().describe(`How many results (default ${DEFAULT_COUNT}, at most ${MAX_COUNT})`),
})

type Args = z.infer<typeof Parameters>

const DESCRIPTION = `Searches the web and returns titles, addresses and short extracts.

- Use it for what may have changed since your training: current versions, releases, prices, who maintains what, and names you do not recognise.
- Use it to find the page, then read the page with webfetch. Do not answer from extracts alone; if you must, say so.
- Prefer official documentation and the project's own repository. For anything that changes over time look at the date, and say how old the source is.
- "Nothing found" and "the search failed" are different; the result says which it was. A failed search does not show that something does not exist.`

export const WebSearchTool: ToolDef<Args> = {
  id: "websearch",
  description: DESCRIPTION,
  parameters: Parameters,
  compact: {
    description: "Searches the web: titles, addresses, short extracts. Read the page with webfetch before you state a fact from it. If the search failed, say that it failed, not that nothing exists.",
    parameters: z.object({
      query: z.string().describe("A few keywords"),
      count: z.number().int().optional().describe(`Default ${DEFAULT_COUNT}, at most ${MAX_COUNT}`),
    }),
  },
  catalog: "websearch(query): search the web",
  compactFrom: 128_000,

  async execute(args, ctx) {
    const query = args.query.trim()
    if (query.length === 0) throw new Error("query is required")

    // The pattern is the query itself. It shows up verbatim in the approval prompt — what
    // the user should see is "what it is going to search for", not a "websearch: *"
    await ctx.ask({ permission: "websearch", patterns: [query], metadata: { query } })

    const outcome = await search({
      query,
      count: args.count ?? DEFAULT_COUNT,
      signal: ctx.abortSignal,
    })

    if (outcome.hits.length === 0) {
      const note = outcome.note ?? "Nothing matched."
      ctx.metadata({ query, provider: outcome.provider, hits: 0 })
      return {
        output: `No results from ${outcome.provider} for ${JSON.stringify(query)}.\n\n${note}`,
        title: `${query} — nothing`,
        metadata: { truncated: false, query, provider: outcome.provider, hits: 0 },
      }
    }

    const body = outcome.hits.map(render).join("\n\n")
    const clean = sanitize(body)
    const findings: Finding[] = scanForInjection(clean.text)

    const output = envelope({
      source: outcome.provider,
      kind: `search results for ${JSON.stringify(query)}`,
      body: clean.text,
      notes: [`${outcome.hits.length} results. Titles and snippets are written by the sites themselves.`],
      findings,
      sanitized: clean,
    })

    const flagged = findings.filter((one) => one.severity === "high").length
    ctx.metadata({ query, provider: outcome.provider, hits: outcome.hits.length, flagged })

    return {
      output,
      title: `${query} · ${outcome.hits.length} results${flagged > 0 ? ` · ${flagged} flagged` : ""}`,
      metadata: {
        truncated: false,
        query,
        provider: outcome.provider,
        hits: outcome.hits.length,
        flagged,
        preview: outcome.hits
          .slice(0, 5)
          .map((hit) => `${hit.title}\n${hit.url}`)
          .join("\n\n"),
      },
    }
  },
}

/**
 * Three to four lines per result.
 *
 * The time **gets its own slot** rather than being stuffed into the snippet: for many
 * questions ("what's been happening lately", "is it still maintained", "what's the
 * latest version now"), a result from 2019 and one from last week differ in value by an
 * order of magnitude, and the snippet itself shows none of that difference. If it can't
 * be had, this part is left out; no guessing.
 */
function render(hit: SearchHit, index: number): string {
  const lines = [`${index + 1}. ${hit.title || "(untitled)"}`, `   ${hit.url}`]
  const facts = [hit.published ? `published ${hit.published}` : "", hit.source ?? ""].filter(Boolean)
  if (facts.length > 0) lines.push(`   [${facts.join(" · ")}]`)
  if (hit.snippet) lines.push(`   ${hit.snippet}`)
  return lines.join("\n")
}
