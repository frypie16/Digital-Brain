# Digital brain

A living 3D map of your thoughts. Paste a transcript of a shower-thought recording, Gemini splits it into thoughts and links them to everything already in your brain, and the result floats in an animated Three.js view you can explore session by session.

Everything runs in the browser. There is no server: your brain is saved in the browser you use, and Gemini is called straight from the page with your own free API key.

## Run it

Open `index.html` in Chrome, Edge, or Safari. It needs an internet connection for the 3D libraries, the fonts, and Gemini.

For the version you and your friend actually use, host it on GitHub Pages (below) so it has a stable address and works on your phone too.

## Connect Gemini

1. Create a free key in [Google AI Studio](https://aistudio.google.com/apikey).
2. In the app, click **Connect Gemini**, paste the key, and pick a model.
3. Click **Save and test**. The test runs four checks:
   - **Reach Gemini from this page**: the browser can call the API directly. This is the open question from the PRD.
   - **Key accepted**: Gemini recognizes the key.
   - **Model available**: the model you picked is on your key's list.
   - **Structured JSON reply**: a tiny request comes back as valid JSON, the same way transcripts will.

**Copy test report** copies the results (never the key) so you can share them.

If **Reach Gemini** fails, try again from the GitHub Pages address rather than a file opened from disk, and check whether a VPN, firewall, or ad blocker is filtering `generativelanguage.googleapis.com`. Either way, ingest still works through the manual route: open **Parse it manually**, copy the prompt into any AI chat, and paste the JSON reply back.

### Keep the key safe

- The key is stored in this browser only (or only for the tab if you uncheck **Remember the key on this device**). It never goes into backups, the repo, or test reports.
- Never commit a key to the repo. The `.gitignore` also keeps brain backups out.
- Use a Google account and project **without billing**. On the free tier a leaked key can only burn free quota, not money.
- Google recommends against shipping keys in client-side code. That's why each person pastes their own key instead of one being built into the site.

### Free tier limits and data

Free-tier limits are per Google Cloud project and vary by model; check yours in [AI Studio](https://aistudio.google.com/rate-limit). Daily quotas reset at midnight Pacific time. If you hit one, the app tells you and the manual route still works.

On the free tier, Google may use what you send to improve its products ([Gemini API pricing](https://ai.google.dev/gemini-api/docs/pricing)). Decide together whether that's fine for your notes.

## If the 3D view doesn't start

The app loads its 3D libraries from the internet: first from esm.sh, then from jsDelivr as a backup. If neither works, the page shows a card that says why:

- **Both sites blocked or offline**: a VPN, content filter, ad blocker, or a locked-down work network is in the way. Turn it off for this page, try another network such as a phone hotspot, or try another browser, then click **Try again**.
- **WebGL or graphics acceleration off**: in Chrome, open Settings > System, turn on "Use graphics acceleration when available", restart Chrome, and reload.
- **Sites reachable but the view still fails**: click **Copy details** and share them. They show which step failed and never include your key.

Your thoughts, backups, and Gemini parsing all keep working without the 3D view.

## Deploy to GitHub Pages

1. Create a repository (public, for free Pages) and add `index.html`, `styles.css`, `app.js`, `README.md`, and `.gitignore`.
2. In the repository, go to **Settings > Pages**.
3. Under **Build and deployment**, set **Source** to **Deploy from a branch**, pick `main` and `/ (root)`, and save.
4. After a minute the site is live at `https://<your-username>.github.io/<repo-name>/`.

You can both use the same site: each person's brain and key live in their own browser.

## Your data

- The brain is saved automatically in the browser (localStorage). Clearing site data deletes it.
- **Save backup** downloads a JSON file. **Load backup** restores it on another device or browser.
- Backups are also how you'll compare brains with your friend later.

## How the code is organized

- `index.html`: markup for the 3D view, panels, and dialogs.
- `styles.css`: design tokens (night sky in dark mode, ink star atlas in light mode) and layout.
- `app.js`, in order:
  - **Config**: storage keys, models, the JSON Schema Gemini fills in.
  - **Gemini**: key storage, `geminiFetch`, `geminiGenerate`, and the connection test. Calls go to `generateContent` with `generationConfig.responseFormat` and fall back to the older `responseMimeType` field if the API rejects it.
  - **Prompt and parsing**: `buildPrompt` and `normalizeResult`, which cleans up unknown themes and broken links before anything is saved.
  - **3D graph**: `3d-force-graph` and Three.js from esm.sh, with bloom, session rings, and theme hubs.
  - **Panels, ingest, settings, events, boot.**

Google now labels `generateContent` as legacy next to its newer Interactions API. It still works and is documented; if it's ever retired, only the Gemini section of `app.js` needs to change.
