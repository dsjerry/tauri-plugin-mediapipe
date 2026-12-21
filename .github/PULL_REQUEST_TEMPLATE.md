## Summary

<!-- What changed and why? -->

## Checklist

- [ ] `cargo fmt --check && cargo clippy --all-targets -- -D warnings && cargo test` pass
- [ ] `cd guest-js && npm test` pass (includes type checks)
- [ ] If a model/command/export/permission changed: `node scripts/check-docs.mjs` and `node scripts/check-release-consistency.mjs` pass
- [ ] Docs / CHANGELOG updated when behaviour, API or models changed
- [ ] No changes to the frozen 1.x surface in `docs/api-stability.md` without an explicit discussion (additions are allowed)
