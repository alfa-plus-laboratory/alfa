/**
 * Templates are only a starting point; the protocol adapter decides the request shape. The
 * model ID must come from discovery or from the user — never guessed. Vendor shortcuts
 * are limited to the two native integrations; other services use the custom endpoint.
 */
import type { ProviderConfig } from "../config/config.ts"
export const PROVIDER_TEMPLATES: Record<string, ProviderConfig> = {
  anthropic: { type: "anthropic", baseURL: "https://api.anthropic.com/v1" },
  openai: { type: "openai-responses", baseURL: "https://api.openai.com/v1" },
  local: { type: "openai-chat", noKey: true },
  // New endpoints try Responses first; services that only implement the old API pick Chat
  // Completions explicitly in the protocol choice.
  custom: { type: "openai-responses" },
}

/** The servers people run at home, on the ports they come with */
export const LOCAL_SERVERS: ReadonlyArray<{ name: string; baseURL: string }> = [
  { name: "llama.cpp", baseURL: "http://127.0.0.1:8080/v1" },
  { name: "Ollama", baseURL: "http://127.0.0.1:11434/v1" },
  { name: "LM Studio", baseURL: "http://127.0.0.1:1234/v1" },
  { name: "vLLM", baseURL: "http://127.0.0.1:8000/v1" },
]
