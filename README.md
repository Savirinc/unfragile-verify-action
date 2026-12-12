# Unfragile Verify

A GitHub Action that checks the MCP servers and AI tools your repository installs or configures against Unfragile's index, and fails the build when one is flagged.

**What it is not.** It is not a dependency scanner. It does not read your lockfile and it does not judge ordinary libraries. **"Unverified" means "we have not checked it", not "bad".**

## Use

```yaml
permissions:
  contents: read

steps:
  - uses: actions/checkout@<full commit SHA>
  - uses: Savirinc/unfragile-verify-action@<full commit SHA>
    with:
      targets: |
        npm:@modelcontextprotocol/server-postgres
```

Pin the Action to a full commit SHA, as you would any third-party action. It needs no token and asks for none.

## What it checks

- **`targets`**: one per line, as `npm:name`, `pypi:name` or `mcp:name`.
- **`config-files`**: MCP config files to read, one path per line, inside the repository. When empty it reads `.mcp.json`, `.vscode/mcp.json`, `.cursor/mcp.json` and `gemini-extension.json` where they exist.

From a config file it reads only plain launcher lines: `npx [-y] <package>`, `uvx <package>` and `pipx run <package>`. The package is checked, not the version. A remote server URL, or a program started any other way (`docker`, `bunx`, `pnpm dlx`, `node`, `sh -c`, a full path to `npx`), is listed as not checked and does not fail the run by default. Read that limit before you trust a green result. A launcher line it cannot read (an extra flag before the package, an odd package spec) fails the run, so nothing is skipped quietly. So does a config file that is not valid JSON, which includes one with comments: name the files you want read in `config-files`, and keep comments out of them. A config file larger than 1 MB is not read and fails the run.

## What the result means

| Verdict | Meaning |
| --- | --- |
| trusted, caution | Checked by Unfragile. The run passes. |
| unverified | Not checked yet. The run passes unless `fail-on` is `unverified`. |
| flagged | A documented problem. The run fails. |
| could not check | The check did not run (network, timeout, an unreadable reply). The run fails, unless `allow-unverified` is `true`, which makes it a warning. |

The run also fails when there is nothing to check.

## Inputs

| Input | Default | What it does |
| --- | --- | --- |
| `targets` | empty | Packages to check. |
| `config-files` | empty | Config files to read. |
| `fail-on` | `flagged` | `flagged` or `unverified`. |
| `allow-unverified` | `false` | Turns a check that could not run into a warning. A flagged package still fails. |
| `api-key` | empty | An Unfragile API key, for higher limits. |
| `version` | `0.13.3` | The exact `@unfragile/mcp-server` version used for the check. |

Outputs: `verdicts` (JSON), `flagged`, `unverified`, `unchecked`, `could_not_check`.

## How it stays safe

- It runs `verify` only. It never runs a command from your config.
- Each target is checked against a strict name pattern before use and is passed as an argument, never as part of a shell string.
- Config files are read as JSON, and only from inside the repository.
- The check runs outside your repository folder and always fetches its package from the public npm registry, so a file in the repository cannot replace it. For the same reason it ignores npm settings in the job's environment.
- The package is fetched at the exact version above, never "latest". The Action uses no other action.
- The pass or fail decision rests on the exit code of the check. A reply it cannot read counts as could not check.

## What leaves your repository

The name of each package it checks is sent to unfragile.ai, and your API key if you set one. Nothing else from your repository is sent. The runner also downloads the `@unfragile/mcp-server` package from the npm registry.

It runs on Linux and macOS runners and needs Node and npm, which GitHub's hosted runners have. It does not run on Windows runners and says so.

## Licence

MIT. Report a security problem to hello@unfragile.ai (see SECURITY.md).
