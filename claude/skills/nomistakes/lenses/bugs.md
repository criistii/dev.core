# Lens: bugs

Find defects that the change introduces or exposes. Most findings here are P0–P2.

## Method
1. Read the whole diff first. Then, for each changed function, read the entire function. Read its callers and callees only where the change could affect them.
2. **Contract changes.** If the change alters any of these, grep for every caller or reader:
   - a signature, a return value or its nullability, or the errors thrown
   - units, threading, or default values
   - persisted keys or schema, notification/event names, or routes

   Audit up to 15 call sites. List the rest in `skipped`.
3. **Sibling variants.** If the change edits one member of a family, check that the siblings got the same change. Families include:
   - iPad/iPhone or platform-specific variants
   - copy-pasted siblings
   - parallel `switch` cases
   - the mirror of a mapping, such as encode vs decode or toDict vs fromDict
4. **Tests.** If an existing test covers behaviour the change altered, check that the test still holds (category `test-gap`). Don't ask for new tests unless the repo's rules require them.
5. **Evidence.** Quote the line or name the search. "Could be a problem" with no concrete path to failure is not a finding.

## Look for
- **crash:**
  - force unwrap, `try!`, `as!`
  - out-of-range index, `first!`/`last!` on an empty collection, unsigned `count - 1`
  - divide by zero, NaN propagating into layout
  - inserting nil into collections (ObjC); unhandled exceptions; unbounded recursion
- **logic:**
  - inverted or always-true conditions, wrong operator precedence, off-by-one
  - wrong variable after copy-paste; a missing `break` or unintended fallthrough
  - comparing an object to 0 instead of its count; float equality
  - date/time-zone/locale/calendar maths
  - state not reset; an early return that skips cleanup; ordering that relies on hash/set order
- **data-compat:**
  - renamed or removed persisted keys, DB/Firestore/Codable field names, enum raw values, user-defaults keys
  - old data no longer readable; schema changes without the version bump the repo requires
- **concurrency:**
  - UI work off the main thread
  - Swift 6 isolation: `@MainActor`, `Sendable`, `nonisolated`, `Task {}` capturing mutable state
  - data races; missing `await`; tasks never cancelled; work continuing after the screen is gone
  - C# `.Result`/`.Wait()` deadlocks; Flutter `BuildContext` used after `await` without a `mounted` check
- **leak:**
  - retain cycles: closures capturing `self` strongly, strong delegates
  - observers/listeners/subscriptions never removed; timers never invalidated
  - streams/files never closed; Core Foundation objects never released
- **error-handling:** swallowed errors or empty `catch`; failure paths that leave partial state; retries without a limit; messages the user sees but that aren't localised (when the repo localises).
- **security:** secrets in code; injection (SQL, shell, HTML); logging personal data; authorization checks that exist only on the client.
- **contract:** a caller or reader broken by the change (see Method 2).
- **incomplete-variant:** a sibling left behind (see Method 3).
- **rule-violation:** anything the repo's CLAUDE.md, its docs or the repo config require or forbid.

## Language notes
- **Swift:**
  - `SWIFT_DEFAULT_ACTOR_ISOLATION`; `@Observable` and view identity
  - `.task` lifetimes; `[weak self]` in long-lived closures
  - `Equatable`/`Hashable` agreeing; `DateFormatter` locale
  - optional chaining that hides a failure
- **Objective-C:**
  - messaging nil silently does nothing (and hides bugs)
  - `CGFLOAT_MIN` is the smallest positive value, not −∞; use `-CGFLOAT_MAX`
  - `NSUInteger` underflow; remove observers in `dealloc`; delegates should be weak
  - `__bridge_transfer` / `CFRelease`
- **C# / .NET MAUI:**
  - `async void` outside event handlers
  - UI updates off `MainThread`; `IDisposable` never disposed
  - event handlers never unsubscribed; `!` silencing a real null
- **Dart / Flutter:** `setState` after `dispose`; controllers never disposed; `mounted` checks.
- **TypeScript / JS:**
  - `==` where `===` was meant; a missing `await`; floating promises
  - mutating props or state; `any` hiding a type error; time zones in `Date`

## Don't report
Style, naming, formatting, missing docs, speculative performance, or anything the repo config lists as intentional.
