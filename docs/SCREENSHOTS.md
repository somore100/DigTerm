# Screenshots to capture

No screenshots are in the repository yet. They must be real captures of the app (no mock-ups). Suggested set, all the
same window size (for example 1280×800), the same theme (one dark, one light version of the first), and a terminal
font size that is readable when the image is shown at half size.

| # | File name | What to show | How to get it |
|---|---|---|---|
| 1 | `fold-before-after.png` | The most important one: a large repetitive output before and after folding, with the line counts visible | Run `seq 1 5000 \| sed 's/^/item /' > /tmp/items.log`, then `digterm /tmp/items.log`. Capture with *No folding*, then with *Fold repeats + number patterns* (shows `item ⟨1…5000, +1⟩ ×5,000` and the counts in the top bar) |
| 2 | `commands-panel.png` | Terminal with the Commands panel: numbered commands with line count, duration and exit code | Run a few commands (`ls`, a failing command, `sleep 2`) |
| 3 | `error-navigation.png` | Viewer on a log with highlighted errors and the ▲ ▼ buttons | Open a real build log, press F8 |
| 4 | `compare.png` | Two runs side by side with differences marked | Run the same command twice, tick both, press Compare |
| 5 | `history.png` | The History dialog | Menu, then *History of earlier sessions…* |
| 6 | `search.png` | The viewer's search with a match | Open a log, search for a word |

Keep the images in `docs/images/` and add a short caption in the README next to each. A short GIF of capture 1 (folding
on and off) is more convincing than a still; record it with any screen recorder and keep it under 5 MB.
