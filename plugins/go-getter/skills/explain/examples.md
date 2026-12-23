# `explain` examples

All examples are synthetic.

## 1. Decisions left open in an earlier reply

**Prompt:** "Explain open decisions."

**What happens:** The assistant had ended a reply with two open choices, a cache layer (in-memory or Redis) and a retry policy (fixed or exponential). It asks the cache question first, because the retry options depend on it, one question per decision, the recommended option first with its tradeoff against the others. It judges both choices worth keeping and records them in the plan under way, does what an answer asked for, and ends with a table of the two choices, what each changed and where it was recorded.

## 2. Nothing is open

**Prompt:** "What is still undecided?"

**What happens:** Every choice the assistant raised was answered, one of them in free text inside another message. It says "No open decisions in this conversation." and stops.

## 3. More decisions than one call holds

**Prompt:** "Go through the decision points."

**What happens:** Six decisions are open. It asks the three that the others depend on first, rechecks the rest against the answers (one is now settled and is dropped), asks the remaining two, then makes one more pass for decisions the answers raised. After that it stops.

## 4. A count, not a list

**Prompt:** "Explain the open decisions."

**What happens:** One open decision is how many days to keep logs. It asks for the number openly with a suggested default instead of a numbered list of day counts.

## 5. No place for the answers

**Prompt:** "Explain open decisions."

**What happens:** The conversation has no plan, brief or decision file. One answer is "Run the tests again". It runs them, creates no file, and closes with the table, saying the choices were not recorded.

## 6. An answer that needs a push

**Prompt:** "Explain the open decisions."

**What happens:** One answer is "Commit and open a draft pull request". It commits, then stops and asks before the push.
