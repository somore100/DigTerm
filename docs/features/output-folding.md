# Folding repeated output

## The problem

Logs repeat themselves: the same line 4,000 times, `item 1` to `item 5000`, the same stack trace over and over. The
interesting line is somewhere in the middle. Folding collapses the repetition and shows how many lines were folded,
so you read 12 lines instead of 15,000.

## How it works

Open an output in the viewer (**Analyze** in the Commands panel, `digterm file.log`, or `cmd 2>&1 | digterm -`) and pick
a mode in the folding menu. Folding is **view only**: the saved output is never changed, and **Raw** in the viewer
shows exactly what the program printed. The viewer always shows both counts, for example `15,009 lines · 12 after collapsing`.

| Mode | What it folds | Example |
|---|---|---|
| Fold exact repeats | identical lines in a row | `line text ×4,213` |
| Fold repeats + number patterns | lines that differ only in numbers | `item ⟨1…5000, +1⟩ ×5,000` |
| Fold repeats + word/field patterns | lines that differ in one word or field | `user ⟨alice ×50, bob ×50⟩ failed to log in ×100` |
| Fold repeated multi-line blocks | the same several lines again and again | `⟲ 3-line block × 40: first line …` |
| Fold repeated blocks (ignore numbers) | the same block with different numbers | same as above |
| Fold lines by minute (timestamps) | lines whose timestamp is in the same minute | one row per minute |
| Show only error lines / warning + error lines | everything else is collapsed | `⋯ N lines hidden` |

Click a folded row to open it; opened groups show a ▾ mark to fold them again.

## Related tools in the viewer

- **Patterns** lists all lines grouped by pattern.
- **Compact…** shortens the display text (fewer spaces, shortened hashes and ids, repeated folders replaced by a short
  tag, shorter timestamps). **Best compression** measures every folding mode and compact option and applies what saves the most.
- **Raw / Formatted** switches folding and compact off and on without losing your choices.

## Copying

While folding is on, copying gives the text you see (the folded version). Switch to Raw, or use the Commands panel's
Copy, to get the original text.

## Limitations

- Folding only joins lines that sit next to each other in the output.
- The viewer keeps a line index in memory (8 bytes per line). Folding also keeps its groups in memory, so output with hundreds of millions of lines is still too much. A single line longer than 8 MB is cut when shown.
