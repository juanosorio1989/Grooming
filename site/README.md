# wagcast.com static site

A minimal public site until the real web app (Plan 07) takes over: a landing page and the privacy
policy at `https://wagcast.com/privacy` (needed by Google sign-in Branding and the SMS sender
registration). Hosted on Cloudflare Pages, project `wagcast`.

- `index.html`, `style.css`: landing page, edited by hand.
- `/privacy`, `/terms`, `/sms`: built from `docs/legal/privacy-policy.md`, `terms.md`, `sms.md` (single source; list
  in `PAGES` in `build.py`); each page's leading `> **Draft…` quote (internal notes) is dropped and the build fails
  if a `[placeholder]` is left.

## Build and deploy

```sh
python3 -m pip install --user markdown                  # needs the markdown package
python3 site/build.py                                   # writes site/dist (git-ignored)
(cd site && npx wrangler pages deploy dist --project-name wagcast --branch main)  # from site/: wrangler refuses the workspace root
```

One-time setup: `npx wrangler login`; Pages project `wagcast` (created 2026-12-03 as classic Pages with
`wrangler pages project create --force`, not a Worker; no `--force` needed after that). Owner, in the dashboard: custom
domains `wagcast.com` and `www.wagcast.com`; Email Routing `support@wagcast.com` to the owner's inbox;
`wagcast.app` redirects (301) to `https://wagcast.com`. See `docs/handoff.md`.

When Plan 07 ships the web app on `wagcast.com`, it must serve `/privacy`, `/terms` and `/sms` too; then retire this folder.
