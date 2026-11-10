# Lens: concise

Find changed lines that could say the same thing with less code, without changing behaviour and without fighting the local style. Rate findings P3, or `minor` when it's only taste.

**Scope:** only lines the diff adds or modifies. Never untouched code.

## Look for
- **redundant:**
  - a check that's repeated or already guaranteed (a nil check followed by optional chaining, `if x == true`, `else` after `return`)
  - no-op casts or conversions
  - a variable used once that only renames something
  - an expression repeated within one function
  - throwaway intermediate collections
- **idiom:** the language's standard construct for what the code spells out by hand:
  - Swift: `guard let x`, `if let x`, `??`, `compactMap`, `first(where:)`, `contains(where:)`, pattern-matching `switch`, key paths
  - Objective-C: literals and subscripting, fast enumeration
  - C#: `??=`, pattern matching, LINQ `Any`/`All`
  - Dart: `??`, collection-if
  - TS: `?.`, destructuring
- **simplify:**
  - nested conditionals that flatten into early returns
  - boolean expressions that reduce
  - branches that do the same thing and can merge
  - a manual loop equal to `map`/`filter`/`contains`/`reduce`

## Never
- Change public names or signatures, persisted keys, or behaviour. Behaviour includes:
  - the order of side effects
  - error/exception types, logging, and what the user sees
  - performance in hot paths
- Reformat or restyle anything beyond the changed lines.
- Swap the file's established idiom for another. If the file consistently uses explicit loops, `->` ivars or a particular brace style, keep it.
- Collapse duplication that the repo docs or the config's waivers say is intentional.
- Trade readability for brevity: no clever one-liners, no nested ternaries, no point-free chains nobody can debug.

## Severity
Use `minor` (reported, never auto-fixed) when the gain is purely stylistic, or when it saves fewer than about 2 lines without removing a real redundancy. Use P3 when it removes real redundancy or a real hand-rolled reimplementation.
