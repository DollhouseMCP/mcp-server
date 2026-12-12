---
name: ensemble-builder
type: skill
format_version: v2
version: 1.0.0
author: DollhouseMCP
description: Compose existing Dollhouse elements into an ensemble and check that its members activate together.
category: knowledge
tags: [onboarding, authoring, ensembles]
parameters: []
instructions: |-
  Clarify the shared task, inspect the user's portfolio, and select the
  smallest set of existing members that can handle it. Explain each role
  and the activation order. Preview the ensemble before saving. Check the
  result for unresolved members and report any failures by name.
---
# Build an ensemble

1. Pick a task and an observable result. For example, turn a question into a short, evidence-backed recommendation.
2. Use `list_elements` and `get_element` to verify each name and type. Check that dependencies are available. If a member is missing, offer an existing alternative or use the Dollhouse `element-builder` skill first.
3. Use `introspect` with query `format` and name `ensemble`. Give one member the primary role. Add supporting members only where they have a distinct job. Avoid duplicates and circular references.
4. Preview the name, description, member list, activation strategy and conflict policy. Explain which memories will be available. Check for name collisions and confirm the plan with the user.
5. Save with `create_element`, follow any confirmation prompts and run `validate_element`. Offer a trial with `activate_element`. Compare the activation report with the proposed list, resolve failures and check the sample result with the user.

## Example composition

For a research brief, start with sequential activation and priority conflict resolution. The analyst weighs evidence, the skill guides the search and the template organizes the result.

```yaml
elements:
  - { element_name: technical-analyst, element_type: persona, role: primary, priority: 100, activation: always }
  - { element_name: research, element_type: skill, role: support, priority: 90, activation: always }
  - { element_name: research-summary, element_type: template, role: support, priority: 80, activation: always }
```
