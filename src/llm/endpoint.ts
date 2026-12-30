/**
 * What an address says about the server behind it.
 *
 * "Local" decides a lot: whether the server is asked for its window, whether a guess of the
 * window is small or large, how long a prompt may take to read, and which fields outside the
 * OpenAI standard are sent. Only Chat Completions counts, because that is what the servers
 * people run at home speak; a private address in front of another protocol is a gateway.
 */
import type { ProviderType } from "../config/config.ts"
import { classifyHostname } from "../tool/web/url.ts"

export function isLocalEndpoint(provider: { type: ProviderType; baseURL?: string; noKey?: boolean; local?: boolean }): boolean {
  if (provider.type !== "openai-chat") return false
  if (provider.local !== undefined) return provider.local
  if (provider.noKey) return true
  return provider.baseURL !== undefined && isPrivateAddress(provider.baseURL)
}

export function isPrivateAddress(baseURL: string): boolean {
  const host = URL.parse(baseURL)?.hostname
  if (!host) return false
  // A name without a dot is only known to this network: a compose service, a machine in the LAN
  if (!host.includes(".") && !host.includes(":")) return true
  // Endings that only a router or a private network gives out
  if (/\.(?:lan|home|ts\.net)\.?$/.test(host)) return true
  const reach = classifyHostname(host)
  // "blocked" is 0.0.0.0 and link-local: nothing a web page may point at, but fine in a config
  return reach === "local" || reach === "blocked"
}

/** How the key goes out. "" for a server without one */
export function authHeaders(provider: { type: ProviderType; apiKey?: string; keyHeader?: string }): Record<string, string> {
  const { type, apiKey, keyHeader } = provider
  if (!apiKey) return {}
  if (keyHeader && keyHeader.toLowerCase() !== "authorization") return { [keyHeader]: apiKey }
  if (!keyHeader && type === "anthropic") return { "x-api-key": apiKey, "anthropic-version": "2023-06-01" }
  return { [keyHeader ?? "authorization"]: `Bearer ${apiKey}` }
}

export function trimSlash(url: string): string {
  return url.replace(/\/+$/, "")
}

/** The address without its version segment, where servers keep what isn't part of the OpenAI API */
export function serverRoot(baseURL: string): string {
  return trimSlash(baseURL).replace(/\/v\d+$/, "")
}
