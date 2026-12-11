# DESIGN — Incident Lens

Incident-specific interface direction built on the project's base design principles. The screen is a calm incident room, not a neon “AI cockpit”: the drama comes from evidence moving and reconciling, not from decorative glow.

## Choices and why

- **Light warm operations room.** Judges need to read dense evidence quickly. Warm paper `#f7f4ed`, warm near-black text, flat ivory panels and generous spacing keep log excerpts readable.
- **One moss accent.** `#1f4634` carries the primary action, active scan state, evidence metadata and confidence. Muted clay/red appears only for severity or true errors.
- **Large opening statement.** “Reconstruct the first hour of an incident in minutes.” explains the product before any sponsor jargon. The first screen also carries the primary action and incident vitals.
- **Evidence-first dashboard.** Repeated hypothesis panels are data objects, not marketing cards. Each has status, confidence, its question, citations and rejection rationale. The right rail is for the immutable bundle and Archil operation map.
- **Honest sponsor visibility.** The Archil panel distinguishes real local searches from explicitly simulated checkpoint/branch/diff rows in mock mode. No fake claim that Archil was used before the real adapter runs.
- **Meaningful motion only.** Active hypothesis panels get a quick scanning pass while agents search. It stops when evidence is concluded; there is no idle shimmer or floating decoration.
- **Typography and numerals.** Inter/system stack, medium-weight large headings, 16px body, tabular numerals for confidence, cost, file sizes and metrics. Code/file references use a real monospace stack because they are data, not costume.
- **Browser surfaces included.** Selection, focus rings, caret and scrollbars use the same warm/moss palette. Keyboard focus is visible on controls and disclosure elements.

## Responsive behavior

- Desktop around 1440px: two-column hero, hypotheses in two columns, evidence/operations rail on the right.
- Narrow/tablet: hero and workbench collapse to one column; vitals become a compact row.
- Phone around 390px: one-column everything, full-width primary action, file sizes hidden before paths truncate, timeline metadata stacked.

## Đã bị chê

(nothing yet for Incident Lens — template created 2026-12-09; reusable criticisms belong in the base design.)
