# Compressing saved output

"Compression" in Digterm means two separate things.

## 1. Compressing saved sessions on disk (gzip)

Saved output grows quickly. Digterm can gzip old sessions to save space; text logs usually shrink to about a tenth of
their size.

- Turn it on in Preferences. Rules: compress closed output older than N minutes, hours, days, months or years, and/or
  when uncompressed output adds up to more than a size limit (the oldest are packed first). It is off by default.
- Sessions stay in History. Opening one unpacks it into a cache folder first, because the viewer reads byte ranges. The
  cache is emptied every time Digterm starts, and **Clear cache** in History empties it on demand.
- Open terminals, sessions younger than 10 minutes and sessions already packed are never chosen.
- The MCP server can read compressed sessions directly.

## 2. Compact view (display only)

In the viewer, **Compact…** shortens how output is displayed: fewer spaces, shortened hashes and ids, repeated folders
replaced by a short tag, shorter timestamps. **Best compression** tries every [folding](output-folding.md) mode and compact
option and applies what saves the most. Nothing is changed on disk; copying while it is on gives the compact text.

## Limitations

- The History dialog's **Hide empty** option has to look inside every session, which unpacks compressed ones into the
  cache. Turn it off if disk space is tight.
- Compression saves disk space only. Opening a very large output still needs memory.
