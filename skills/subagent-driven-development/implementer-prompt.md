# Selected implementer prompt

```text
ASDF_RESULT_CAPTURE=<controller-supplied capture marker JSON>
ASDF_INVOCATION=<controller-supplied exact invocation proof JSON>
Read <current invocation file> first, then <exact task brief>.
Execute only this selected task under asdf:executing-plans and the invocation's
supplied bindings. Use its codeRoot/branch, current execution packet, normal
repository instructions and repository build/test helpers.
Use the canonical CLI's code-path -Work <key> before each edit.
Full-route scope is the approved plan; no-HLD scope is the request/acceptance
checklist. Preserve baseline failures and unaffected completed work.
Implement changed behavior with TDD. Commit only when authorized. Read your
own diff; the controller collects a separate scoped reviewer result.
Return actual declared outputs, code/test indexes and distinct completed task
numbers as the stage-worker JSON contract. Do not invent test/review/human
receipts, choose another stage or dispatch another workflow.
```
