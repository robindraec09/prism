# Contributing

Contributions are welcome: code, docs, bug reports and ideas.

- **Read the [contributor guide](https://github.com/robindraec09/prism/blob/main/CONTRIBUTING.md).** It covers setup, the commands CI runs, how roadmap tasks and pull requests work, and the rules every PR follows.
- **Follow the [code of conduct](https://github.com/robindraec09/prism/blob/main/CODE_OF_CONDUCT.md).**
- **Report a bug or request a feature** with the [issue forms](https://github.com/robindraec09/prism/issues/new/choose).
- **Pick a task** from the [roadmap](https://github.com/robindraec09/prism/blob/main/docs/ROADMAP.md).

## Improve these docs

This site's source is in [`docs/site`](https://github.com/robindraec09/prism/tree/main/docs/site) of the repository. Every page has an **Edit this page on GitHub** link at the bottom.

```sh
corepack enable
pnpm install --frozen-lockfile
pnpm docs:dev      # local preview with live reload
pnpm docs:build    # the static site, in docs/site/.vitepress/dist
```

Code samples live in `docs/site/examples/` and are pulled into pages with `<<< @/examples/...`. `pnpm typecheck` compiles them against the current API, so a sample cannot drift from the code.
