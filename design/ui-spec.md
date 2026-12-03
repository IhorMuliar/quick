# Quick: UI spec

«Quick» is only the icon name; an in-app title would clutter her clean sheet.

## Main screen

- **Frame**: white, forced light, height = `visualViewport.height`, static. Columns: sheet + 48pt gutter; rows: safe areas around the sheet. Only the sheet scrolls; nothing is `position: fixed`.
- **Sheet**: one textarea, system 17/24pt, black, padding 8/6/30%/20pt (top/right/bottom/left), so "end" shows clean space to write in.
- **Arrows**: 22pt chevrons, #8E8E93, 44×44pt buttons, always visible.
- **Direction** (her sketch): top ⌄ goes to the end, bottom ⌃ to the start. One constant (`TOP_ARROW`) swaps them.
- **Scroll**: smooth, about 300ms. Beyond 3 screens: jump, then smooth the last screen.
- **Caret**: keyboard down: the arrow only scrolls. Keyboard up: it also moves the caret there and keeps the keyboard up. Tapping below the last line puts the caret at the end.
- **Launch**: last position; keyboard only if empty.
- **Keyboard up**: the frame shrinks, so ⌃ sits above Safari's form bar. That bar (greyed ⌃⌄ and ✓) can't be removed; ✓ or dragging the text down closes the keyboard.

## Setup (once)

Read-only «Имя: Quick» (`username`) and a password field (`new-password`). iOS offers a strong password and saves it to «Пароли». «Готово» works offline; the copy uploads later. «У меня уже есть копия» opens Restore.

## Restore

Password (`current-password`), filled in from «Пароли». «Вернуть записи» → «Возвращаю…» → sheet. Wrong password: one red line, input kept, no lockout. The copy is found by the password, so "wrong password" and "no copy" get the same message.

## Backup status

Nothing while it works, offline, or under 3 days behind: the phone always saves first, so an indicator would only worry her. After 3+ days without a copy, one grey 13pt line appears after the text (not editable, not saved, gone after the next copy): «Копия не обновлялась 5 дней. На телефоне всё сохранено — нужен интернет.»

## Check page

`/check`, unlinked; the owner sends it. Wording final in the mockup.

## Icon

1. Her sketch, ⌄⌃ in her pen's ink blue (**recommended**: it's hers, and it shows the use).
2. A heavy «Q».
3. Note's full stop with speed lines (could be mistaken for Note).

Recovery relies on iCloud Keychain being on; the owner should check once.

## Open questions for her

1. Top arrow goes to the end, bottom to the start: right?
2. Should ⌄ also open the keyboard, ready to write at the end?
3. Which icon?
