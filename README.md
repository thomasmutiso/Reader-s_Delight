# Reader's Delight — book reader

A reading app that runs in the browser and installs on a phone or laptop.

| Feature | How it works |
|---|---|
| Formats | PDF, EPUB, MOBI, AZW3, FB2, CBZ (comics), DOCX (Word), TXT / Markdown, HTML |
| Remembers your place | Saves where you stopped in every book. Reopening resumes there. |
| Bookmarks | Tap the ribbon (or press **B**) to mark a page. All bookmarks are listed in the side panel. |
| Flip or scroll | Settings (**Aa**) → *Flip pages* (page-turn) or *Scroll* (continuous). |
| Search | Magnifier (or **Ctrl+F**) searches the whole book and jumps to each match. |
| Clickable contents | The contents list (or **T**) jumps straight to any chapter or topic. |
| Comfort | Page colours (paper, white, sepia, night), text size, typeface, line spacing, PDF zoom. |
| Privacy | Books are stored only in the reader's own browser. Nothing is uploaded. |
| Offline | After the first visit it works without internet, and can be installed as an app. |

Keyboard: ← → or PageUp/PageDown turn pages · B bookmark · T contents · Ctrl+F search · Esc close panels.

Books protected with DRM (Kindle store purchases, Adobe-protected EPUB/PDF) cannot be opened by any third-party reader.

## Deploy on Render (free static site)

1. Create a new **private** repository on GitHub (e.g. `readers-delight`) and upload everything in this folder, keeping the folder structure.
2. In Render: **New → Blueprint**, pick the repository. Render reads `render.yaml` and creates the `readers-delight` static site.
   *Or* **New → Static Site**, pick the repo, leave Build Command as `echo ok`, set Publish Directory to `.`.
3. Open the `https://readers-delight.onrender.com` address Render gives you.

Static sites on Render do not sleep, so the reader opens instantly.

## Run on your own computer

Any static web server works, for example:

```
python -m http.server 8080
```

then open http://localhost:8080

## Built with

- [foliate-js](https://github.com/johnfactotum/foliate-js) (MIT) — EPUB, MOBI, AZW3, FB2 engine
- [PDF.js](https://mozilla.github.io/pdf.js/) (Apache 2.0) — PDF engine
- [mammoth.js](https://github.com/mwilliamson/mammoth.js) (BSD-2) — Word documents
