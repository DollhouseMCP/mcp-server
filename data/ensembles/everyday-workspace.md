---
name: everyday-workspace
type: ensemble
format_version: v2
version: 1.0.0
author: DollhouseMCP
description: Turn meeting notes or a research question into a decision, a project brief and a manageable next step.
tags: [planning, research, decisions]
activationStrategy: sequential
conflictResolution: priority
contextSharing: selective
elements:
  - { element_name: technical-analyst, element_type: persona, role: primary, priority: 100, activation: always }
  - { element_name: eli5-explainer, element_type: persona, role: support, priority: 95, activation: always }
  - { element_name: workspace-preferences, element_type: memory, role: support, priority: 90, activation: always }
  - { element_name: project-notes, element_type: memory, role: support, priority: 85, activation: always }
  - { element_name: meeting-notes, element_type: template, role: support, priority: 80, activation: always }
  - { element_name: project-brief, element_type: template, role: support, priority: 75, activation: always }
  - { element_name: task-manager, element_type: agent, role: support, priority: 70, activation: always }
  - { element_name: research, element_type: skill, role: support, priority: 65, activation: always }
  - { element_name: data-analysis, element_type: skill, role: support, priority: 60, activation: always }
  - { element_name: research-assistant, element_type: agent, role: support, priority: 55, activation: always }
  - { element_name: research-summary, element_type: template, role: support, priority: 50, activation: always }
---
# Everyday workspace

Ask what the user needs to decide and who will read the result. Check workspace preferences for the desired format and project notes for earlier decisions. Both memories start empty.

- For a meeting, use the meeting notes template to separate decisions from open questions. Have the task manager turn agreed actions into a short plan.
- For an open question, use the research skill to compare sources. Bring in the research assistant for deeper work and data analysis for numerical claims. Record evidence and uncertainty in the research summary.
- For a decision, have the technical analyst compare options and the explainer describe the trade-offs in plain language. Use the project brief to capture the choice, risks and next steps.

Offer to save the decision and its rationale in project notes for the next session. Save only what the user approves.
