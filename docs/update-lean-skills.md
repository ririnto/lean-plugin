# Update the bundled Lean skills

The adapter ships the Markdown guides and license from `leanprover/skills`.
To refresh them, choose and review an upstream commit in a local clone.
From the adapter root, run:

```sh
git -C "$UPSTREAM_CLONE" archive --format=tar.gz --prefix=lean-skills/ \
  "$UPSTREAM_COMMIT" LICENSE 'skills/*/SKILL.md' > assets/lean-skills.tar.gz
```

Check for new license notices or supporting files required by the guides.

Read the source revision from the archive itself:

```sh
gzip -dc assets/lean-skills.tar.gz | git get-tar-commit-id
```
