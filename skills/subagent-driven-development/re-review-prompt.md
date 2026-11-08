# Selected repair review

Use the task-reviewer prompt with the current invocation, original findings,
actual repair diff and fresh source/test evidence. Verify each real finding's
resolution and tightly coupled regressions. Return the original JSON verdict,
unresolved findings and Markdown report; no new routing or receipt is created
by the reviewer.
