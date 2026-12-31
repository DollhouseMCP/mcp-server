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

Check the instructions returned by `get_element`. An explicitly blank persona `instructions` field triggers a warning even if the body contains reference material.

For a template, check the saved variable declarations. In `metadata.examples`, provide sample output or nonblank values for at least one referenced input and every required input without a default. Zero and false are valid samples.

Run `render` with realistic data. The server checks the assembled output for injection, including text split across variables. Review the resulting Markdown table. A multiline value can break a cell even when the placeholder has a label or formatting. Supply complete rows on a separate line.

A partial `list_elements` result includes `complete: false` and per-file `failures`. Inspect the listed references and correct rejected files individually. Deleting unrelated files is unnecessary.
