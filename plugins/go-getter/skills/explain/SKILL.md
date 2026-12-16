---
name: explain
description: Turn the decisions the assistant stated in its own replies and nobody has answered yet into questions, each with a recommendation, alternatives and their tradeoffs. Use when the user asks to "explain open decisions", "what is still undecided", or to go through the decision points of the conversation. Not for a plan the user brings to be stress-tested (`clarify`) or for what the project already decided (`query`).
---

Collect the decisions *I stated* in this conversation that the person has not answered, explain each with a recommendation and alternatives, and ask them with the host's question tool. Write nothing and run nothing.

Question shape, option cap, tradeoffs, recommended-first and batching follow `../../shared/ask-protocol.md`; read it first.

## Collect

1. Read the assistant's replies in this conversation, oldest first. A decision is a choice the assistant named as open, left to the person, or asked and got no answer to.
2. Drop a decision the person answered, including an answer in free text or inside another message, and one they dropped on purpose. When unsure whether an answer settled it, keep it and say so in the question.
3. Take only decisions from the conversation. Do not search the knowledge base or the plans for more; a *fact* a command could answer is looked up, not asked.
4. If nothing is open, say "No open decisions in this conversation." and stop. Never invent a decision to have something to ask.

## Order

Dependencies first: a decision that changes the options of another is asked before it. Then by impact, the one that changes the most work first. Ask in waves of at most four questions per call; after each wave recheck the rest and drop or reword what the answers settled.

## Explain each decision

Per question: one sentence of what is being decided and why it is open, then the options. Each option names its tradeoff against the others; the recommended one is first and marked "(Recommended)". Say what the recommendation rests on. A count, date or size is asked openly, not as a list.

## After the answers

Scan once more for decisions the answers raised and ask those the same way. Then stop: no third pass; the person can run this skill again.

Close with a table: decision, the choice, what it changes. A choice the person gave as free text is quoted short. That is the whole output; do not record the choices in a plan, a decision or a file, and do not start the work. Recording is the person's next request.

## Out of scope

Stress-testing a plan the person brings (`clarify`), generating options before any exist (`brainstorm`), answering what the project decided (`query`), drafting decisions (`capture`, `roadmap`).
