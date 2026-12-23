## Previous run

An earlier commit of this change was reviewed before. Its findings are in the previous findings file listed below. The reviewers may have left an unfixed one out because it is already on the PR, so its absence from their reviews does not mean that it is fixed. Check each one against the code as it is now, and account for every one:

- **Still present:** write it as a finding with `- Status: still-open`. Copy its title exactly, keep its previous Source, and update the severity, location, impact and recommendation to match the current code. Omit `Raised as` when neither reviewer raised it this time.
- **Not present:** list it in a `## Closed` section after the findings, one line each, as `- <title, copied exactly> (fixed | declined | no longer applies): <reason>`. Name the code that fixed it. Use `declined` only when a reply in its thread under "Prior review comments" says why it will not be changed and the code does not contradict that reason.

Merge a finding from this run that describes the same problem into its still-open finding. Give every other finding `- Status: new`. The `Status` line goes directly after `Severity`. For a finding that you mark `still-open`, do not use the source `already-raised`.

The first sentence of the Summary still gives the verdict on the change as it is now.
