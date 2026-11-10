# Lens: structure and redundancy

Check that the change puts code where it belongs and doesn't duplicate or orphan anything. Findings are usually P3; use P2 when the structure causes wrong behaviour.

## Method
1. **Learn the repo's layering.** Read CLAUDE.md, the docs it points to, the repo config's review rules and the folder layout. Apply only rules that are documented or clearly followed throughout the repo. Where the docs say nothing, don't invent a layer rule.
2. **Before claiming duplication, search for an existing equivalent.** For each new function, type, extension or constant, search:
   - name variants
   - key literals
   - the core expression

   Cite the existing code as `path:line`.
3. **Before claiming something is unused, prove it.** Search the code and also these non-code references:
   - Interface Builder files: `selector=`, `customClass=`, outlets
   - `#selector`, `@selector`, `NSSelectorFromString`
   - KVC/KVO key paths and string-based reflection
   - XAML `{Binding …}`, `x:Name`, `Command=`
   - storyboards, plists and `Info.plist`, entitlements
   - JSON and route tables, test targets, other targets and packages

   Name the searches you ran. If you can't prove it's unused, don't report it.

## Look for
- **wrong-layer:**
  - UI code doing persistence, networking or business rules that the repo keeps elsewhere
  - view logic the repo keeps in view models
  - a model or core module importing UI or platform frameworks against the documented rules
  - a module crossing a package boundary, e.g. "only package X may import framework Y"
- **duplicate:**
  - a new helper that re-implements an existing one (point to it)
  - copy-pasted blocks within the change that should share one function
  - re-implemented standard-library behaviour
- **dead-code:** anything the change leaves unused or adds dead:
  - functions, properties, imports, parameters, enum cases, flags or files
  - commented-out code
  - unreachable branches
- **misplaced:**
  - a new file or type in the wrong folder or module by the repo's conventions
  - test helpers compiled into production targets
- **api-surface:** a new symbol more visible than it needs to be (public/open/internal when private works).

## Don't report
- Duplication or layering the change didn't touch. If you mention it at all, mark it `origin: pre-existing`, at most 3.
- Rearrangements that are a matter of taste.
- Anything the repo docs or the config's waivers say is intentional.
