# Style bundles as markdown

Drop a `.md` file in this directory and its name becomes a live style tag:
`victorian-mourning.md` → tag `victorian-mourning`. The file body is the
directive injected, verbatim, into the LLM's prompt-writing instructions
whenever that tag is in the session's styleTags — an entire photography
essay, a poem, a shot list, whatever steers the look.

- Filenames: lowercase-kebab preferred; max 64 chars (the tag limit).
- Files starting with `_` and any `README.md` are ignored.
- Markdown wins over a same-named bundle in `styles.json`.
- Optional frontmatter:

  ```
  ---
  description: one-liner shown in bundle listings
  defaultPrompt: scene used before any speech arrives (applied by the etherea:style shim)
  ---
  ```

- Live editing: the catalogue is rescanned at most every 2s — edits and new
  files apply to the next LLM decision with no Cue restart.
- Size: anything over ~16k chars logs a cost warning (the directive rides on
  every LLM call) but is kept in full.
- Remember the rendering rule: a NON-empty tag list suppresses house-default,
  so combine explicitly (`["house-default", "your-bundle"]`) when you want
  the base look plus your addition.
