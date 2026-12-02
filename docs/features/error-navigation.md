# Jumping between errors

## The problem

A long output hides the one line that matters. You do not want to search for `error`, then `failed`, then `denied`, one
word at a time.

## How it works

The viewer recognises lines that contain error words and warning words. The default error words are:
`error, errors, fail, failed, failure, fatal, panic, crash, crashed, segfault, denied`. Words are whole words and
not case sensitive. Change them (and add your own) with the **Words…** button; the same lists drive the highlighting.

- **▲ / ▼ Error** buttons, or **Shift+F8 / F8**, jump to the previous or next error line.
- The folding menu has **Show only error lines** and **Show only warning + error lines**. Everything else collapses into
  `⋯ N lines hidden` rows, and you can still open them.
- **Highlight** colours the matching words. It is purely visual.

Which lines count as errors depends only on the word lists. Digterm does not know what the program meant, so a line that
says "0 errors" is also an error line.

## Limitations

- Word matching is whole-word and literal. There are no regular expressions.
- Words in languages other than those you list are not recognised, and highlighting of words with non-ASCII letters
  (for example Cyrillic or accented words) is currently not reliable.
