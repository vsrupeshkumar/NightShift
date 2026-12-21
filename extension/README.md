# StillGone for GitHub

Use an unpacked Manifest V3 extension to open a file from github.com in the local Guard rehearsal form. It requires a running, previously protected archive.

1. In a checkout of this branch run `npm ci`. Follow [Guard setup](../docs/guard.md) to record your own workspace.
2. Open `chrome://extensions`, enable Developer mode, choose **Load unpacked** and select this **extension** directory.
3. Run `npm run guard -- lab --state ../archive --key ../work.sgkey` using your own archive and key paths. Open the terminal's private link locally. The simulated timeline has no pairing button.
4. Click **Pair GitHub**. Open a GitHub file page and optionally select a function name. Click **Open in StillGone**.
5. Confirm the repository, relative path and symbol. A GitHub branch containing slashes can leave extra path segments in the suggestion. Correct them manually. The extension cannot determine whether GitHub and the archive contain matching revisions.
6. Choose one recorded checkpoint and the desired scope. Click **Rehearse rollback**. Review the diff and run the [CLI behavior checks](../docs/causal.md) before any export.

Pairing binds one open Guard document. Reloading or closing the tab invalidates the binding. Pair again after a reload. If a GitHub navigation does not show the button, reload that file page.

## Access and validation

Content scripts run on GitHub pages and the loopback Guard path. The background worker stores the paired tab and document identifiers in Chrome session storage. Only an explicit click on a GitHub blob page sends the repository name, suggested path and optional identifier to that tab. No GitHub API token or remote service is required. No source file is downloaded. The extension cannot approve or deliver a rollback.

The browser regression test uses a local GitHub-shaped page, an actual protected Python checkout and the same extension scripts. Headless shell uses simulated Chrome messaging. Set EXTENSION_CHROME to a full Chrome for Testing executable to load the actual unpacked extension and run the native path with Playwright available.

```sh
node --test test/browser/extension.e2e.ts
```

Native extension loading and live GitHub navigation still require validation before distribution.
