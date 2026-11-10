# Lens: runtime

Run the app and check that what the change touched works on screen. You look for what reading the code can't show: a layout that breaks, a control that does nothing, text that's cut off, state that goes wrong after a real interaction.

**Scope:** only the screens the prompt lists. They were picked from the files the diff changed. Never explore the rest of the app.

## Method
1. **Read the diff first** (the context file). For each screen, write down what the change should make visible or possible. That list is what you check; it keeps you from wandering.
2. **Reach the screen** by the route the config gives. If the app isn't where the config says it starts (a leftover session, a prompt), get it there first.
3. **Look before you touch.** Look at the screen, then act. After every action, look again and compare what you see with what you expected.
4. **Exercise the change.** Use what the diff added or altered: tap the new control, fill the changed form, drag the thing that moves. Include one unhappy path the code handles (an empty field, a value at its limit, cancelling halfway).
5. **Vary only what the prompt's "Variations" lists** (orientation, window width, language, appearance), and only on screens where the diff touches layout or text.
6. **Save evidence.** For each finding, note the steps that led to it and save a screenshot with the command the prompt gives. Where the prompt gives none, quote what you read on the page or in the console instead.

## Look for
- **broken:** a crash, a hang, a control that does nothing, an action whose result never appears, a screen that can't be left.
- **wrong-result:** the app shows or saves something different from what the code and the brief say it should.
- **layout:** overlapping or clipped content, content hidden behind a system bar, the keyboard or a fixed header, a control off screen or too small to hit, a layout that breaks in a listed variation.
- **text:** truncated or untranslated text, a raw key or format placeholder on screen (`%@`, `{0}`, `{{name}}`), a wrong plural form, a unit, date or number format other than the one the config says the app shows.
- **errors:** an error the change causes that the app logs but doesn't show, where the target lets you see it (a browser console, a failed request).
- **state:** stale content after a change, a selection or a field that resets by itself, a button enabled when the rules say it shouldn't be, an error message that never clears.

## Don't report
- Anything on a screen the prompt didn't list, unless it blocks reaching one that it did. Then report only the block.
- Design opinions: colour, spacing or wording you'd have chosen differently.
- Problems the repo docs or the config list as known, or waive as intentional.
- Artefacts of the test setup: a slow first launch, a software keyboard that doesn't show, a "save password" prompt, a development-only banner or overlay.
- Something you saw once and can't make happen again. Try a second time; if it doesn't repeat, list it under "Could not check" with what you saw.

## Severity
- **P0:** a crash, or data lost or written wrong.
- **P1:** what the change is for doesn't work.
- **P2:** it works, but something visible is wrong on the main path (clipped, stale, mistranslated).
- **P3:** wrong only in a variation or on an unhappy path, with a way around it.
- **minor:** cosmetic and arguable.

## Never
- Use a target (a simulator, a browser address), a backend or an account other than the ones the prompt gives.
- Sign out, delete data or change settings anywhere but in the test setup you were given.
- Edit, create or delete files, apart from saving screenshots where the prompt says.
- Claim something works without having seen it on screen. "Not checked" is a valid answer; a guess is not.
