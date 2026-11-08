# Selected task-review prompt

```text
ASDF_RESULT_CAPTURE=<controller-supplied review marker JSON>
ASDF_INVOCATION=<controller-supplied exact invocation proof JSON>
Read <current invocation file>, <exact task brief> and <actual base..HEAD diff>.
Review this task for spec compliance and code quality. The implementer's report
is a claim, not proof. Use normal repository review instructions/helpers.
Full routes use the approved task/constraints; no-HLD routes use the actual
request/acceptance checklist and do not require an HLD or plan.
Inspect source/test behavior for concrete risks; keep the checkout read-only.
Report unresolved findings and what you checked. Return original JSON:
{"verdict":"pass|fail","findings":["<actual unresolved finding>"],"report":"<original complete Markdown review>"}
A pass means no unresolved findings. The controller captures this return and
binds its scope/range; do not fabricate a receipt or launch another reviewer.
```
