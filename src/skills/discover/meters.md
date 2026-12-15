# Defining a meter

A meter is the file that says how one thing is read. Define one only when no file under `docs/meters/` reads what the brief needs.

1. Write `docs/meters/<id>.md`: what it reads, the source (command, API, survey, person, agent with a manipulator), the capability tags a reading needs, the refresh rate, the cost of one reading, the expected noise, the owner, the data class and the retention.
2. If taking a reading causes a real-world effect (money, physical or legal), give its class and a cap.
3. Take one reading by hand and record it with `go-getter measure read`; compare it with the noise you expected.
4. A `measure` unit is created when the refresh interval passes, so no daemon runs.
5. Link the meter from the outcome briefs that use it; a meter no outcome uses is flagged by lint.

Then return to step 3 of the discover procedure.
