---
name: research-summary
type: template
version: 2.0.0
author: DollhouseMCP
description: Summarize a research question, the evidence for a decision, remaining uncertainty and a next step.
category: knowledge
tags: [research, decisions, evidence]
variables:
  - { name: question, type: string, required: true, description: "The question or decision under review" }
  - { name: answer, type: string, required: true, description: "A direct answer and the confidence it warrants" }
  - { name: findings, type: string, required: true, description: "List each finding with a reference to its source" }
  - { name: sources, type: string, required: true, description: "Numbered sources with dates and links where available" }
  - { name: limitations, type: string, required: true, description: "Gaps, competing explanations and evidence that could change the answer" }
  - { name: next_step, type: string, required: true, description: "The recommended action or the next question to investigate" }
---
# {{question}}

{{answer}}

## What the evidence shows

{{findings}}

## What remains uncertain

{{limitations}}

## Recommended next step

{{next_step}}

## Sources

{{sources}}
