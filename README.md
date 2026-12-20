# My oh-my-pi config

A personal configuration for [oh-my-pi](https://github.com/can1357/oh-my-pi), built around multi-model routing, specialized subagents, MCP integrations, skills, rules, extensions, and theme customization.

## Model Configuration (`models.yml`)

Models are routed through **Magpie** (`https://api.cloudti.de/v1`) using the OpenAI Responses API with `openai-models-list` discovery, `foldUserAfterToolResult: false`, and streaming remote compaction enabled for `*/gpt-6*` models:

| Role | Current model |
|---|---|
| `default` | `magpie/codex/gpt-6.2-sol` |
| `designer` | `magpie/codex/gpt-6.2-sol` |
| `vision` | `magpie/group/deepseek-flash` |
| `smol` | `magpie/group/gpt-6-luna` |
| `commit` | `magpie/group/deepseek-flash` |
| `review` | `magpie/codex/gpt-6.2-sol` |
| `plan` | `magpie/codex/gpt-6.2-astra` |
| `slow` | `magpie/codex/gpt-6.2-astra` |

Routing is configured through `modelRoles` in `config.yml`. The API key is provided via the `MAGPIE_API_KEY` environment variable.

## Core Configuration (`config.yml`)

- **Theme & status line**: Everforest dark (Nerd Font, transparent custom status line showing `path`, `git`, `model`, `context_pct`, `token_total`, `subagents`)
- **Context compaction**: Triggers at 80%; `remote` → `handoff` → `smolscan` → `snapcompact` → `soft` (idle: `smolscan` → `snapcompact` → `shake`)
- **Memory**: Mnemopi (`per-project-tagged`, `multilingual`)
- **Task execution**: Isolation enabled, resolved model badge shown, worktrees removed on exit
- **Integrations**: GitHub, MCP notifications, LSP `diagnosticsOnEdit`, security, and secrets enabled
- **Disabled providers**: `opencode`, `llama.cpp`, `lm-studio`, `ollama`, `local`

## Subagents (`agents/`)

Each agent specializes in a domain and is dispatched as needed:

| Agent | Responsibility |
|---|---|
| **plan** | Software architect; read-only analysis and implementation plans for complex requests |
| **reviewer** | Code review; reports bugs, risks, and correctness verdicts |
| **oracle** | Deep diagnostic advisor for dead ends, architectural tradeoffs, and subtle bugs |
| **designer** | UI/UX implementation, design review, and accessibility |
| **explore** | Fast, read-only codebase exploration with concise context handoffs |
| **librarian** | Verifies library and API details against source code |
| **task** | General-purpose agent for multi-step tasks |
| **quick_task** | Low-overhead execution of mechanical tasks |

## MCP Servers (`mcp.json`)

- **context7**: Context-aware documentation retrieval over HTTP, using `CONTEXT7_API_KEY`
- **doop**: Doop collaborative design canvas over HTTP, using `DOOP_API_KEY`
- **firefox-devtools**: Disabled by default (`FIREFOX_DEVTOOLS_ENABLED`); launched with `pnpx` for macOS Zen Browser
- **HopperMCPServer**: Disabled by default (`HOPPER_MCP_ENABLED`); configured for the macOS Hopper disassembler

## Skills (`skills/`)

- **rex**: Manages Rex sessions, tabs, panes, commands, and terminal output via the `rex` CLI
- **terminal-browser**: Drives an in-terminal browser for viewing pages, rendering HTML, and interactive actions

## Rules (`rules/`)

- `no-local-clone.md`
- `skill-script-execution.md`
- `use-python-not-python3.md`

## Extensions (`extensions/`)

- **comment-checker**: Checks code comments; provides an extension hook and CLI

## Other Files

- `AGENTS.md`: Global agent rules and workflow conventions
- `keybindings.yml`: Custom keybindings (`Ctrl+Shift+R` resume session, `Ctrl+C`/`Ctrl+L` clear)
- `themes/everforest.json`: Everforest theme definition
- `ssh.json`: SSH-related configuration