# Validating an ensemble with expert-ensemble-forge

After saving the members, run MCP-AQL `validate_element` on each template and skill, then on the assembled ensemble. Use `strict: true` before handing off the ensemble. Inspect the validation report's status and warnings even when the MCP request succeeded.

```json
{
  "operation": "validate_element",
  "element_type": "ensemble",
  "params": { "element_name": "research-team", "strict": true }
}
```

| Check | Standard | Strict |
| --- | --- | --- |
| Sequential, descending priorities with last-write | Warning | Error |
| Two or more always-active personas | Warning | Error |
| Support outranks core or primary, or the named entry skill has lower priority than another skill | Warning | Error |
| Missing or unreadable direct member | Error | Error |
| Empty member instructions or scope prevents readback | Warning | Warning |
| Undeclared template placeholder or unused required variable | Error | Error |
| Missing worked template example | Warning | Error |
| Multi-item variable in a Markdown table cell | Warning | Warning |
| Beginner skill with zero proficiency and at least 4,000 characters or two numbered gates | Warning | Warning |

Use `conflictResolution: priority` when higher priorities should win. Activate a second persona conditionally or in a separate session. Review any member the current session could not check. Validate nested ensembles separately.

For a template, check the saved variable declarations and supply an example with sample variables or output in `metadata.examples`. Review the instructions returned by `get_element`. Render a realistic example, including any multiline variables, and check the resulting table. Supply entire rows on a separate line when values can span multiple lines.

A partial `list_elements` result includes `complete: false` and per-file `failures`. Inspect the listed references and correct rejected files individually. Deleting unrelated files is unnecessary.
