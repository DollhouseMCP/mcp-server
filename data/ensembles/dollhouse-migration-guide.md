---
name: dollhouse-migration-guide
type: ensemble
format_version: v2
version: 1.0.0
description: >-
  Guide a DollhouseMCP v2.0.x upgrade, a move to self-hosted Postgres or
  hosted Dollhouse, or a rollback. Immediately after activating this ensemble,
  read or activate the dollhouse-upgrade-migration skill directly to load the
  complete v2.1.0 walkthrough.
author: DollhouseMCP
created: 2026-12-15T15:52:00.000Z
modified: 2026-12-15T15:52:00.000Z
tags:
  - migration
  - upgrade
  - postgres
  - hosted
  - dollhousemcp-starter
elements:
  - element_name: dollhouse-expert
    element_type: persona
    role: primary
    priority: 100
    activation: always
  - element_name: dollhouse-upgrade-migration
    element_type: skill
    role: support
    priority: 95
    activation: always
activationStrategy: sequential
conflictResolution: last-write
contextSharing: selective
allowNested: true
maxNestingDepth: 5
unique_id: ensembles_dollhouse-migration-guide_1797349920000
---

# Dollhouse migration guide

Immediately read or activate the `dollhouse-upgrade-migration` Dollhouse skill
directly. The v2.1.0 ensemble activation summary lists members and omits their
step-by-step instructions. If the skill is missing, pause and help the user
locate it before attempting any migration.

Use `dollhouse-expert` to explain one choice at a time. Start with the local
version and backup checks. Wait for the user's choice of destination and
explicit confirmation for each import, configuration change and restart.
