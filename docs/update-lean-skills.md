# Update the bundled Lean skills

The adapter ships the Markdown guides and license from `leanprover/skills`.
To refresh them, choose and review an upstream commit in a local clone.
From the adapter root, run:

```sh
git -C "$UPSTREAM_CLONE" archive --format=tar.gz --prefix=lean-skills/ \
  "$UPSTREAM_COMMIT" LICENSE 'skills/*/SKILL.md' > assets/lean-skills.tar.gz
```

Check for new license notices or supporting files required by the guides.
Update the pinned source link in the README and the MCP resource list in
`src/mcp-tools.ts` if the snapshot changes.
Use a clean build directory when removing a previously bundled skill.
Run `pnpm pack` and inspect the archive before distributing it.
The installed-command test reads each advertised guide over MCP stdio.
