---
name: alfa-mcp
description: connecting an MCP server (where servers are defined, ${VAR} for tokens), why a server does not show up, why a project's servers need /mcp trust
---

# Connecting an MCP server

alfa uses other people's MCP servers and is not one itself. A connected server's tools are named `mcp__<server>__<tool>`.

## Where servers are defined

**For this machine**, under `"mcp"` in `{{configFile}}`:

```json
{ "mcp": { "servers": {
    "github": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-github"],
                "env": { "GITHUB_TOKEN": "${GITHUB_TOKEN}" } },
    "docs":   { "url": "https://mcp.example.com/mcp", "headers": { "Authorization": "Bearer ${DOCS_TOKEN}" } }
} } }
```

**For this repository**, in `.alfa/mcp.json` at its root. A definition here wins over one of the same name above:

```json
{ "servers": { "db": { "command": "mcp-postgres", "args": ["--dsn", "${DATABASE_URL}"] } },
  "use": ["db-prod"] }
```

**On the shelf**, under `"mcp": { "library": { … } }` in `{{configFile}}`: kept, but not connected until a project asks for it by name with `use`. Good for one client's database or something heavy. `use` can only name a server, never define one.

A server has either `command` with `args`, `env` and `cwd` (default: the repository root), or `url` with `headers`. For both: `enabled: false` keeps a definition without connecting it, and `tools: { "include": […], "exclude": […] }` limits which of its tools are offered; `timeout` is how many seconds one call may take. `{ "enabled": false }` alone, in `.alfa/mcp.json`, switches off a server of that name from `{{configFile}}`.

## Tokens

Any value may contain `${NAME}`, which is filled in from the environment when the server starts. `.alfa/mcp.json` goes into git, so a token belongs in a variable. A variable that is not set is an error, not an empty string: the server is not started, and `/mcp` names the variable.

## A project's server waits for the user

A project's definition names a program to run or an address to call, and the user may never have read it. So it waits as `needs-approval` until the user runs `/mcp trust <name>`. `/mcp` shows the command or address and the variables it would get. The approval holds for exactly this definition; after a change it asks again. Servers from `{{configFile}}`, also those a project names with `use`, need no approval.

This is the user's decision. Say that a server is waiting and what it would run, and never work around the wait by starting the command through `bash`.

## When a server does not show up

`/mcp` lists every server with its state, the reason for a failure and the file it came from. In the order they usually occur:

1. `needs-approval`: from the project, and not trusted yet. Not a fault.
2. `could not start "<command>"`: the program is not on `PATH`. Run that exact command in a terminal. On Windows a program in the project folder doesn't count, and one that is a `.cmd`, as `npx` is, takes no argument with `& % ^ | < > "` in it: put such a value into `env`, or start `node` with the server's script.
3. A variable that is not set: the message names it.
4. The process ended at once, or the address did not answer: the server's own error. `ALFA_DEBUG=1` keeps its stderr in alfa's log file.
5. `off`: `enabled` is false.

A broken server costs its tools and nothing else. A lost connection is tried again on the next call; `/mcp reconnect <name>` does it at once, and also starts a server that failed at the beginning. A server that was added to a file connects the next time alfa starts.

When the tools of the servers would take more than a tenth of the model's window, they are not in the tool list; `more_tools` finds and runs them. Tools that a server marks as always loaded stay in the list as long as they fit.

Calls pass the same permission check as any other, under the name `mcp` with `server/tool`, so "don't ask again" can cover one tool or a whole server.
