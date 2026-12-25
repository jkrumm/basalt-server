---
product: basalt-server
name: Shared parts
about:
  - basalt-server
outcome: Code that several repos copied has one owner, and the mistakes they share are caught by a check
title: Code that several repos copied has one owner, and the mistakes they share are caught by a check
---

The fleet sweep of 2026-12-24 read every repo of the owner, about 4,200 confirmed findings. This plan holds what only a
look across repos shows: parts that several repos wrote, and mistakes that several repos repeat. A part is here when two
repos wrote it, a second reader could not show that the copies differ for a reason, and a named repo adopts it. Each
adopter's row lies in its own repo and waits for the release.

Out of scope: a break of the published API, and a shared part that only makes things look alike. Judged and left as
copies: a launchd deploy command, a merge guard, CI lane scripts, a CLI framework, date helpers, app route screens, SSE
clients, migration runners, a Swift package.
