---
name: alfa-config
description: how alfa itself is configured (config.json and auth.json, adding a provider, a local server or an API key), and why a provider is missing from /model
---

# Configuring alfa itself

Two files, both outside the project:

- `{{configFile}}`: providers, models, default model, preferences, permission rules. It holds no keys.
- `{{authFile}}`: API keys only, mode 0600, shaped `{ "<provider>": { "apiKey": "…" } }`. An entry with another shape is dropped without a word: alfa starts normally, and the provider is missing from `/model`.

There is no `~/.alfa/config.json`. In a repository, `.alfa/` holds `memory/`, `skills/` and `mcp.json`; a `config.json` there is a plan, and nothing loads it: there is no project-level version of the two files above. `.alfa/mcp.json` names the project's MCP servers, with `${VAR}` for tokens, and a server from it starts only after `/mcp trust <name>`; `alfa-mcp` has the details.

`/setting` is the normal way to change all of this. It can add, edit, disable and delete providers and models, and it takes keys as hidden input. A change made there works at once, and you can switch immediately after a successful test. A change made by hand in a file needs a restart.

## Keys

- For `auth.json`: **never read it.** `/setting` and `{{program}} auth login` ask for the key without showing it, and the program loads, merges and writes in one step; `read` then `edit` is exactly the wrong shape for you.
- **A real vendor key must never pass through you**: do not print one, accept one in the conversation or put one on a command line. A key that was pasted should be treated as exposed and rotated. Send the user to `/setting` or `{{program}} auth login`.
- `auth login` preserves existing model records, limits and reasoning settings. It tests the key when a model is given.
- A local server without a key uses `noKey: true`, not a dummy credential. `{{program}} auth login --no-key --base-url <address>` sets one up.

## Providers

Any number can stand side by side. The address, the model name and the numbers below are placeholders; take yours from the documentation of the endpoint.

```json
{
  "model": "local/your-model",
  "providers": {
    "anthropic": { "type": "anthropic" },
    "openai":    { "type": "openai-responses", "baseURL": "https://api.openai.com/v1" },
    "local":     { "type": "openai-chat", "baseURL": "http://127.0.0.1:8080/v1", "noKey": true,
                   "models": { "your-model": { "limit": { "context": 65536, "output": 8192 } } } }
  }
}
```

- `type` is one of exactly three: `anthropic` (Messages), `openai-responses` (Responses) and `openai-chat` (Chat Completions, which local servers speak). No former aliases are accepted or migrated. An unknown type opens the Settings provider repair page; `-p` stops with the error.
- `baseURL` includes `/v1` when the vendor expects it. A missing `/v1` is the usual reason for a 404. Leave it out for a vendor's own endpoint.
- A provider without a key is not available, unless it has `noKey: true`. A failed model list never proves that no models exist: type the exact model name.
- Models are written `provider/model` everywhere: `/model local/your-model`, `-m local/your-model`. Names that are not listed work too.

The environment is stronger than both files: `{{envPrefix}}KEY_<NAME>` and `{{envPrefix}}BASE_URL_<NAME>` for a provider (`my-gateway` becomes `MY_GATEWAY`), `{{envPrefix}}MODEL` for the default model, and `ANTHROPIC_API_KEY` and `OPENAI_API_KEY` for the built-in ones. If a setting seems to be ignored, look there first.

## Settings of one model

Under `providers.<id>.models.<name>`:

- `limit`: context and output tokens. alfa asks a local server for its real window and uses the smaller number. Without either it assumes 32,768 for a local endpoint and says so, 256,000 for a public one and for the name of a known hosted model behind a local gateway. A larger number does not make the model take more; the server has to be started with it. Below 16,384 `/model` does not take the model.
- `profile`: `auto` (default), `full` or `compact`. `compact` is a short prompt with few tools; auto takes it for a local endpoint and for a window up to 64K.
- `sampling`: `temperature`, `topP`, `topK`, `minP`, `presencePenalty`. Nothing is sent that is not set here or known for the model family.
- `thinkingBudget`: tokens the model may think per reply, where the server can limit it. `extraBody`: fields sent with every request as they are.
- `images`: `false` for a model that rejects images. It gets a one-line note instead. A local server is asked at every start, so it needs no entry.
- `promptProfile`: `openai-codex` for a GPT model on `openai-responses` that should edit with patches.

On the provider, `"local": true` says that a server runs on the user's own hardware when its address does not show it, and `false` that a private address leads to a hosted service.

`/effort none|low|medium|high|xhigh|max|default` sets how hard the model thinks; `none` turns thinking off where that is possible, and `default` sends nothing. An endpoint that rejects the setting needs `/effort default`. `/think on|off` switches thinking itself.

`/context` shows how full the window is. `/cache-hit` shows how much of recent requests came from the provider's cache; a value shown as unknown was not reported and is not zero.
