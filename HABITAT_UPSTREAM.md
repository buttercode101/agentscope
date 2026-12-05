# Habitat runtime provenance

The vendored `habitat/` package is synchronized from [buttercode101/Habitat](https://github.com/buttercode101/Habitat).

- Current vendored upstream commit: `b823836d826a73f1edcea3ff0c5b7ba7399a6219`
- Latest inspected upstream commit: `6983dc897fa2f10fc0bfe6bec683f3615a555579`
- The changes from the vendored revision through `241b9d0b842171367026e871c91cb214f28f1934` changed web, acceptance, and documentation files; no vendored runtime source file changed.
- The subsequent upstream commits through `6983dc897fa2f10fc0bfe6bec683f3615a555579` were web dependency maintenance (`next` 16.4.6 and development-only `@types/node` 26.6.11) plus status/maintenance documentation. No vendored runtime source file changed.
- Automated synchronization creates a review pull request; it never silently overwrites the integration.
- Run the full AgentScope test suite and verify the read-only Habitat bridge before merging a sync.

Do not edit the vendored runtime independently. Make runtime changes in Habitat upstream, then use the synchronization workflow.
