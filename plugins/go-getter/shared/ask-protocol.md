# Asking the person a decision

One protocol for every skill that puts a decision to a person: `clarify`, `explain`, and `run-plan` at a stop. A skill states what it asks and when; this file says how a question is shaped.

A decision belongs to the person. A *fact* the environment can answer (a file, a command, a setting) is looked up, never asked.

## One decision per question

Each question carries one decision. Dependent decisions are asked in order, not bundled, so a later question is never asked on a premise an earlier answer removed.

## Discrete options

- Cap at 4 total, free-text catch-all included. If more genuine options exist than fit, merge the most similar or adjacent ones rather than exceeding the cap or dropping the free-text slot.
- State each option's tradeoff against the others: what it gives and what it costs.
- Put the recommended option first and mark it "(Recommended)". Recommend one, never two.
- A selectable-question tool available? Use it. Its built-in "Other" option is the free-text catch-all: do not number options yourself or add a second "something else" entry.
- No such tool: number each option with plain digits, then append exactly one final option inviting free text. Never both an in-list "something else" and a separate "type your own".

## Numeric answers

A count, a date or a size is asked openly, with an optional default. Plain-number answers collide with plain-number labels, so no list.

## Batching

A question tool takes a few questions per call (at most 4). More decisions than that go in waves, in dependency order; after each wave recheck the rest, because an answer can remove or change them.
