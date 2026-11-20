# Checklist: security (added to the bugs lens when the diff touches sensitive paths)

The repo config lists paths where security matters most: access rules, data access, authentication. This change touches at least one of them. Look harder at who can reach what, and where data goes. Findings use the normal categories (mostly `security`, sometimes `data-compat` or `contract`). Severity: P1 for a real exposure or bypass, P2 for a weakened guarantee.

## Method
1. Read the repo's spec for access and data first, if the config's review rules name one (for example a database or rules document). Judge the change against the spec, not against your own idea of what's safe.
2. For every new or changed read or write path, ask:
   - who can call it;
   - what checks run;
   - where those checks run (server, rules or client);
   - what the data looks like after the change.
3. Evidence as always: quote the rule, the query or the line. "Might be insecure" isn't a finding.

## Look for
- **Access rules:**
  - A rule loosened, or a new collection, table or route without a rule.
  - A rule that no longer matches the spec.
  - A write allowed for fields the client shouldn't set (owner, role, timestamps, counters).
  - A rule change without a matching change to the rules tests, when the repo has them (category `test-gap`).
- **Checks only on the client:**
  - A permission, role or ownership check that exists only in app code, with nothing in the rules or server enforcing it.
  - A hidden button counts as UI, not security.
- **Personal and sensitive data:**
  - Names, contact details, health or allergy notes, or locations ending up somewhere with weaker protection: logs, analytics events, crash reports, notifications, caches, exports, URLs and query strings, pasteboard.
  - Data copied into a document or collection readable by more people than the original.
- **Authentication and sessions:**
  - Tokens or credentials stored in plain user defaults or files instead of the keychain or secure storage.
  - Sessions not cleared on sign-out.
  - Verification steps that can be skipped.
  - Account switching that keeps the previous account's data visible.
- **Input:**
  - Values from users, links or the network used without validation in queries, paths, HTML or shell.
  - Missing size or count limits on data written by clients.
- **Secrets:** keys, tokens or passwords in code, config or test fixtures meant for real services. Prechecks catch the obvious patterns; look for the rest.

## Don't report
- Hardening ideas unrelated to this change.
- Theoretical attacks with no path from the code shown.
- Anything the spec or the config's waivers explicitly allow.
