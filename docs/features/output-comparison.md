# Comparing two command outputs

## The problem

You ran the same build or test twice and want to know what changed, without reading both outputs line by line.

## How it works

1. In the Commands panel, tick **exactly two** commands.
2. Press **Compare**. The two outputs open side by side with changed, added and removed lines marked.

Options in the compare view:

- Dates, times and ids are ignored by default, so a log that differs only in timestamps shows no differences.
- An option to also ignore all numbers.
- An option to show only the differences.
- Buttons to jump to the next difference.

## Limitations

- Up to 8 MB of output per command.
- The comparison is line based.
