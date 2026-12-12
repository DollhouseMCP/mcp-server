---
name: element-builder
type: skill
format_version: v2
version: 1.0.0
author: DollhouseMCP
description: Guide someone from a recurring task to a tested Dollhouse persona, skill, template, agent, or memory.
category: knowledge
tags: [onboarding, authoring, elements]
parameters: []
instructions: |-
  Ask for one example of the result the user wants to repeat. Identify what
  should stay the same next time and recommend one element type. Check the
  portfolio for a match before drafting. Show the draft, respect confirmation
  requests, then validate the saved element and try it with a second example.
---
# Build one reusable element

Start with the work. For example, ask what makes a useful handoff at the end of a shift.

| What should carry over? | Build | Include in the draft |
| --- | --- | --- |
| A way of explaining things | Persona | Audience, tone and an example response |
| A repeatable procedure | Skill | Inputs, ordered steps and a check for success |
| The shape of a deliverable | Template | Named variables, required inputs and a sample rendering |
| A goal that takes several steps | Agent | A goal, success criteria, permitted tools and a stopping point |
| Facts to recall in another session | Memory | Purpose, privacy and retention. Start empty unless the user chooses what to save. |

## Draft and try it

1. Use `list_elements` to check for existing work. Suggest a short name. If it is taken, offer to reuse the existing element or choose another name.
2. Use `introspect` with query `format` and the chosen type. Check the fields for `create_element`. Show the proposed name, description and draft together.
3. Once the user agrees, call `create_element`. Follow any confirmation prompt. If the write fails, keep the draft and explain what needs correcting.
4. Read it back with `get_element` and run `validate_element`. Try a small example with fresh inputs. Ask before running an agent or saving any personal information.

For a handoff template, try two variables, `completed` and `next_step`. Render a sample with “Draft reviewed” and “Check the figures”. Both values should appear under the right headings.
