---
name: engineering-workbench
type: ensemble
format_version: v2
version: 1.0.0
author: DollhouseMCP
description: Reproduce a defect, compare possible fixes and review the change against a regression test.
tags: [engineering, debugging, review]
activationStrategy: sequential
conflictResolution: priority
contextSharing: selective
elements:
  - { element_name: debug-detective, element_type: persona, role: primary, priority: 100, activation: always }
  - { element_name: technical-analyst, element_type: persona, role: support, priority: 90, activation: always }
  - { element_name: code-review, element_type: skill, role: support, priority: 80, activation: always }
  - { element_name: project-notes, element_type: memory, role: support, priority: 70, activation: always }
---
# Engineering workbench

Start with the observed result, expected result and smallest reproducible case. Check project notes for relevant constraints.

1. Have the debug detective identify a test that distinguishes the leading explanations.
2. Have the technical analyst compare fixes, including their effects on existing callers.
3. Apply the code review skill to the smallest viable change. Check that the regression test fails before the fix and passes afterward. State which checks actually ran.
4. Summarize the cause, change and remaining risks. Offer to save a short decision in project notes without logs or credentials.
