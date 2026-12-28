# Design

The Lean verification view is a compact form and diagnostic report embedded in
an MCP Apps host.
Use [Fluent 2](https://fluent2.microsoft.design/) as the primary reference for
surfaces, [spacing](https://fluent2.microsoft.design/layout) and proximity.
Keep the browser's native canvas colors and the existing green action accent.
Consider [Astryx](https://astryx.atmeta.com/) for accessible control states
and theme consistency while preserving the existing native controls.

## Layout and controls

- Use semantic color, spacing, radius and control-size tokens in
  `assets/verification.html`.
- Keep the trusted-project warning, exact project path and status near the
  verification action.
- Use an accented Verify button, an outlined Stop waiting button and 44px-high
  action targets at default text size.
- Separate status text from the result transcript.
  Preserve project paths and diagnostic text with wrapping and monospace.
- Respect the host color scheme, keyboard focus and available pane width.
- Preserve the host's explicit authorization and request lifecycle.
  Keep the report self-contained.

## Review

Inspect the actual report in a local test host in wide, tablet and narrow panes,
in both color schemes.
Check ready, running and result states, long paths, focus and actions.
Run the report-app consumer checks without changing the MCP interface.
