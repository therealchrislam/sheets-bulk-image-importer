# Google Sheets Bulk Image Importer

Insert multiple local image files into a Google Sheet in bulk, starting at a
chosen cell and flowing down a column or across a row — as either anchored
images or true "image in cell" values.

## Phase 1 — Research findings

**1. Does Sheets API v4 support true "image in cell" insertion?**
No — not via the REST API. The "Insert image in cell" type (the one that
scrolls, sorts, and filters with the cell) has no `batchUpdate` request in
Sheets API v4. It's only reachable through **Apps Script**, via
`SpreadsheetApp.newCellImage()` + `CellImageBuilder`, then
`Range.setValue(cellImage)`. This was added a few years after the older
`Sheet.insertImage()` (floating/anchored) method, which *is* Apps-Script-only
too — there's no REST equivalent for that either. Bottom line: **any
programmatic image insertion into a Sheet, of either kind, has to go through
Apps Script (or a bound/Editor Add-on running Apps Script under the hood)**,
not raw Sheets API v4 calls from an external server.

**2. The critical asymmetry that shapes the whole design:**
- `Sheet.insertImage(blob, col, row)` (anchored/floating) **accepts an
  in-memory Blob directly** — you can hand it the raw bytes of a locally
  selected file with zero intermediary.
- `CellImageBuilder.setSourceUrl(url)` (true in-cell) **only accepts a URL**
  — there is no blob/base64 option. A locally selected file *must* be hosted
  somewhere public-ish first to get that URL.

This means "true in-cell" images are strictly more expensive to insert: they
require uploading to Drive, sharing the file "anyone with the link," and
building a URL Sheets' image-rendering service can fetch (I used
`https://drive.google.com/thumbnail?id=...&sz=w1000`, the commonly-recommended
stable pattern; `uc?export=view` links are flakier). That upload is also a
real privacy tradeoff worth flagging to users: it makes each image
individually accessible to anyone who has the link, even though it's not
publicly indexed or listed. For client-confidential images, anchored mode
avoids that exposure entirely.

**3. Size/format/count limits (per Google's own docs — plus one they don't
document):**
- Formats: PNG, JPG, GIF. **No SVG.**
- Size: **50MB per image**, per Google's written docs for Sheets generally.
- **But** `Sheet.insertImage(blob, ...)` (anchored mode) enforces its own,
  much stricter, essentially undocumented quota that only showed up once we
  tested against a real sheet: **2MB blob size and ~1 megapixel
  (1,048,576px) per image**, thrown as `"The blob was too large. The maximum
  blob size is 2MB. The maximum number of pixels is 1 million."` This is a
  real gap in Google's own docs, not something either of us missed reading —
  it only surfaces at runtime. **True in-cell mode is not subject to this**
  (it goes through Drive + a URL, not a blob straight into `insertImage`),
  so it can hold full-resolution originals. This flips part of the Phase 1
  recommendation below: anchored mode needs client-side downscaling to
  survive typical camera/phone photos (routinely 3–15MB, several megapixels),
  which the sidebar now does automatically (see Phase 2).
- No official hard count limit, but very large batches will be gated by
  Apps Script's ~6-minute execution timeout per run (see Phase 2 handling)
  and, for in-cell mode, Drive storage quota.
- True in-cell images always fill their cell's current dimensions — you
  can't set a fixed pixel size on the image itself, only on the row height /
  column width. Anchored images can be sized independently of the cell.

**4. OAuth scopes:**
- `spreadsheets.currentonly` — sufficient for a container-bound script that
  only touches the sheet it's attached to (narrower than full `spreadsheets`).
- `drive.file` — only needed for true in-cell mode, and only grants access to
  files/folders the app itself creates or that the user explicitly opens with
  it — the scope reviewers most like to see. **Two caveats found in live
  testing, both about which Drive API surface you use, not the scope
  itself:**
  - `drive.file` covers *creating* a folder and *reopening it later by ID*,
    but **not** searching/listing Drive by name
    (`DriveApp.getFoldersByName()` throws `"Specified permissions are not
    sufficient... Required permissions: drive.readonly || drive"`). Fixed by
    creating the upload folder once and remembering its ID in per-user
    `PropertiesService.getUserProperties()`, rather than searching for it by
    name on every run.
  - More surprising: **`DriveApp.createFolder()`/`.createFile()` themselves
    require the full `drive` scope, even for content the app just created**
    (`"Specified permissions are not sufficient to call
    DriveApp.createFolder. Required permissions: .../auth/drive"`). The
    built-in `DriveApp` service turns out not to respect `drive.file` at all
    for writes. The fix was switching to the **Advanced Drive Service**
    (Drive API v3, `Drive.Files.create()` / `Drive.Permissions.create()`,
    enabled via `enabledAdvancedServices` in `appsscript.json`) — that REST
    surface does honor `drive.file` correctly for app-created items. Net
    result: `drive.file` stays sufficient, avoiding the much heavier
    Marketplace verification tier that full `drive` scope triggers — but it
    only works if you reach for the advanced service instead of `DriveApp`.
- `script.container.ui` — implicit requirement for showing the sidebar.

### Recommendation
Ship **both** modes. Anchored image is the simpler default for typical
"logo/headshot per row" use (no Drive dependency, no external sharing), but
**its ~1MP/2MB blob quota means it can't take a photo straight off a phone
or DSLR without downscaling first** — the sidebar now does that
automatically and re-encodes as JPEG when needed. If a customer's source
images need to stay full-resolution, true in-cell mode is the one that can
actually hold them, at the cost of the Drive-upload/sharing step. Surface
that choice in the UI rather than picking one silently (already done in the
sidebar's mode banner).

## Phase 2 — What's built here

- [`Code.gs`](Code.gs) — server-side logic: menu, sidebar bootstrap, image
  validation, cell-size expansion, both insertion modes, per-image error
  handling.
- [`Sidebar.html`](Sidebar.html) — the picker UI: multi-file select with
  thumbnail previews, starting cell (defaults to your current selection),
  direction toggle, spacing, insertion-mode toggle (with the tradeoff banner
  above baked in), fit-to-cell vs. fixed-px sizing, and a live per-file
  success/error list.
- [`appsscript.json`](appsscript.json) — manifest with the minimal scopes
  above.

### Setup — testing this in a real sheet

You don't need any local install for this phase; everything runs inside
Google's own Apps Script editor.

1. Open (or create) a Google Sheet at [sheets.google.com](https://sheets.google.com).
2. Go to **Extensions → Apps Script**. This opens the Apps Script editor
   bound to that specific sheet.
3. You'll see a default `Code.gs` with an empty `myFunction()`. Select all
   its contents and delete them, then paste in the contents of this repo's
   [`Code.gs`](Code.gs).
4. Click the **+** next to "Files" → **HTML** → name it exactly `Sidebar`
   (Apps Script adds the `.html` itself). Paste in the contents of
   [`Sidebar.html`](Sidebar.html).
5. Click the gear icon (**Project Settings**) in the left sidebar, check
   "Show `appsscript.json` manifest file in editor," go back to the editor,
   open `appsscript.json`, and replace its contents with this repo's
   [`appsscript.json`](appsscript.json).
6. Save the project (**Ctrl/Cmd+S**, or the disk icon). Name it something
   like "Bulk Image Importer" when prompted.
7. Go back to the Google Sheet tab and **reload the page**. After a couple
   seconds you should see a new **Bulk Image Importer** menu next to Help.
8. Click **Bulk Image Importer → Open sidebar**. The first run will prompt
   you to authorize — click through **Continue → pick your account → Advanced
   → Go to [project name] (unsafe)**. That "unsafe" warning is expected and
   standard for any script that hasn't gone through Google's Marketplace
   verification yet (Phase 4 covers that); it's your own script running in
   your own account, not third-party code.
9. Select a few test images, set a starting cell, pick a direction, and
   click **Insert images**. Watch the per-file status list at the bottom.

### Known Phase 2 limitations (by design, for now)
- No progress *during* a batch — results come back all at once when the
  Apps Script call returns. For very large batches (dozens of large files)
  you may want to chunk the calls; flagged for Phase 3 if it becomes a
  problem in practice.
- No explicit check for Apps Script's ~6-minute execution ceiling — if you
  hit it, insertion will error partway through with Google's own timeout
  message rather than a friendly one. Worth hardening before customer use.
- Protected ranges/sheets are handled per-image (a protected cell shows as
  an "error" row rather than aborting the whole batch), but this hasn't been
  tested against every protection configuration (partial-range protection
  with specific editors, etc.).
- Client-side downscaling for anchored mode always re-encodes as JPEG once
  it kicks in, which drops alpha transparency from PNGs that actually exceed
  the 1MP/2MB quota. Fine for photos; if a customer needs a large *and*
  transparent PNG anchored to a cell, true in-cell mode is currently the only
  path that preserves both. Worth a sharper per-format strategy before
  charging for this.
- **In-cell mode's 20MB safety limit is an educated guess, not a verified
  number.** Unlike the anchored-mode 2MB/1MP quota (found by hitting the
  actual Apps Script error live), this threshold hasn't been confirmed
  against a real oversized upload — it's a conservative margin chosen
  because base64 inflates transfer size ~33% and large `google.script.run`
  payloads are known to get unreliable well under Apps Script's 50MB quota.
  Worth testing with a genuinely large (15-25MB) source file and tuning the
  `INCELL_SAFE_MAX_BYTES` constant (in both `Code.gs` and `Sidebar.html` --
  keep them in sync) if it turns out too conservative or not conservative
  enough.

### Fixed after live testing (worth knowing why)
Both of these were caught by actually running the tool against a real sheet,
not by reading Google's docs — noted here since they shape the design above:
- **"The blob was too large"** from `insertImage()` — Apps Script's
  undocumented 2MB/1MP quota on anchored images. Fixed by downscaling
  oversized images client-side (canvas resize + JPEG re-encode) before
  sending, only when anchored mode is selected.
- **"Specified permissions are not sufficient to call
  DriveApp.getFoldersByName"** — `drive.file` scope doesn't cover Drive-wide
  search. Fixed by creating the upload folder once and remembering its ID in
  per-user properties instead of searching for it by name each run.
- **"Specified permissions are not sufficient to call DriveApp.createFolder.
  Required permissions: .../auth/drive"** — `DriveApp`'s write methods need
  the full `drive` scope regardless of who owns the item; only the Advanced
  Drive Service (`Drive.Files.create()`) honors `drive.file` for content the
  app itself creates. Fixed by switching folder/file creation and sharing
  (`Drive.Permissions.create()`) to the advanced service — see the OAuth
  scopes section above for the full story.
- **"Fit to cell" images rendering huge, with the row/column blown open to
  match** — `sheet.insertImage()` auto-expands the row/column to the image's
  native size the instant it's inserted; the old code read
  `getColumnWidth()`/`getRowHeight()` *after* that insert, so "fit to cell"
  was just re-applying the already-expanded size back onto itself. Fixed by
  capturing the cell's original dimensions before inserting, and explicitly
  resetting the row height/column width afterward (anchored images float
  over the grid independent of the cell's own size, so shrinking the cell
  back down doesn't clip them).

## Phase 3 — Converting to an installable Add-on

**Done in code already:**
- `appsscript.json` has an `addOns.common` block (name, logo, homepage
  trigger) and an `addOns.sheets` block declaring Sheets support.
- `Code.gs` has `onInstall(e)` (mirrors `onOpen`), `onHomepage(e)` returning
  a Card Service homepage card (required for Editor Add-ons — the sidebar
  stays HTML Service, that's still fully supported alongside a Card Service
  homepage), and `showSidebarFromCard(e)` bridging the homepage button to
  the existing sidebar.
- `logoUrl` in the manifest is currently a **placeholder** Google-hosted
  icon so the manifest validates — swap it for a real hosted icon URL
  (128×128 PNG, your own branding) before actually publishing.

**Still manual, not code:**
- **Move to a standalone Apps Script project** connected to your own
  **custom Google Cloud project** (Cloud Console → new project, then Apps
  Script → Project Settings → swap from the default GCP project to that
  one). The Marketplace SDK requires a project you control — this can't be
  done by editing files, it's a Cloud Console step.
- **Test via Deploy → Test deployments** installed on a couple of different
  Google accounts to confirm the homepage card and menu both show up
  correctly as an installed (not bound) add-on.
- Optional: add a short first-run explanation of *why* `drive.file` is
  requested (only relevant if in-cell mode is used) — reviewers and users
  both tend to appreciate this for anything beyond the most trivial scope,
  even though it's not a hard requirement.

## Phase 4 — Marketplace readiness

**Done:**
- ✅ **OAuth verification — approved.** `drive.file` and
  `spreadsheets.currentonly` were non-sensitive and needed no review. The
  one sensitive scope, `script.container.ui`, went through Google's
  Trust & Safety review and was **approved** (confirmation received
  2026-08-13) — no CASA security assessment was required, consistent with
  the non-sensitive/sensitive-but-not-restricted classification predicted
  above. Two rounds of feedback were involved before approval:
  1. The homepage URL failed an early automated branding check
     ("not registered to you," "doesn't explain the app's purpose," "app
     name doesn't match") — root-caused to missing meta tags
     (`<meta name="description">`, Open Graph tags) and, more
     fundamentally, to using a GitHub Pages subdomain instead of a domain
     verifiable via WHOIS/Search Console. Fixed by adding the meta tags
     *and* moving to a real registered domain
     (`bulkimageimportertool.com`, verified in Search Console via DNS TXT
     record) — see the GitHub Pages custom domain + DNS records at the
     registrar for how that's wired up.
  2. Human review (Trust & Safety) rejected the first demo video for not
     showing the actual Google OAuth consent screen with scopes expanded
     (it only showed the app's own sidebar UI), and flagged the privacy
     policy for not explicitly labeling four required disclosures: what
     data is accessed, how it's used, who it's shared with, and how it's
     protected. Fixed by re-recording the demo video to include the
     consent screen (revoke access at
     [myaccount.google.com/permissions](https://myaccount.google.com/permissions)
     first to force a fresh prompt), and restructuring the privacy policy
     into four explicitly headed sections matching Google's exact
     categories.
- ✅ Custom domain, DNS, and SSL cert (`bulkimageimportertool.com`, via
  GitHub Pages custom domain + 4 A records at the registrar) — replaces
  the original `therealchrislam.github.io` hosting.
- ✅ Real logo, uploaded to the OAuth consent screen's Branding tab.
- ✅ Billing account linked to the GCP project.
- ✅ Monetization fully built and tested end-to-end (see the section
  below) — Stripe Payment Links, webhook receiver, license gate.

**Still ahead:**
- **Marketplace SDK listing**: enable the Marketplace SDK in Cloud
  Console, fill out the Store Listing (icon, screenshots, short + long
  description, category, support URL — privacy policy/ToS/homepage are
  already live and can be reused). The pricing field there
  (Free / Paid with free trial / Paid with free features / Paid) is
  **display-only** — confirmed Google doesn't process payment for an app
  like this, which is why the Stripe-based gate below exists.
- Submit the listing for **Marketplace policy review** — separate from the
  OAuth verification above, checks listing content/policy compliance
  rather than data access. Budget real time for this even though OAuth
  verification is done.
- **Before switching Stripe from test mode to live mode**: rotate
  `WEBHOOK_TOKEN` to a properly random value (the working token as of this
  writing is not one — replace it) in both Script Properties and the
  Stripe webhook URL, and swap the Payment Links in `Sidebar.html` for
  their live-mode equivalents.

## Monetization — how the free/paid split works

**Free**: anchored image mode, unlimited.
**Paid** ($7/mo or $49/yr): true in-cell mode.

License state lives in Script Properties as a single small JSON map
(email → `{status, customerId, updatedAt}`) — deliberately not a separate
Sheet or database, so it needed no additional OAuth scope beyond
`userinfo.email` (added so the script can reliably identify who's asking).

**How it's enforced:**
- `insertImages()` in `Code.gs` checks `isPaidUser_()` before allowing
  `mode === 'incell'` and throws a clear error if not licensed — this is
  the actual enforcement.
- The sidebar also checks license status on load (`getLicenseStatus()`)
  and shows an upgrade banner + disables the Insert button client-side when
  in-cell mode is selected without a license — this is just UX, not
  security; the server-side check above is what actually matters.

**Keeping license state in sync with Stripe:**
- `doPost(e)` in `Code.gs` is a webhook receiver, listening for
  `checkout.session.completed` (marks the payer's email active) and
  `customer.subscription.updated`/`.deleted` (marks it active/canceled
  based on subscription status, matched by Stripe customer ID).
- **Known limitation, found while building this**: Apps Script's
  `doPost(e)` does not expose arbitrary HTTP request headers, so Stripe's
  standard `Stripe-Signature` header (used for HMAC signature verification)
  can't be read here. The workaround is a shared-secret query parameter on
  the webhook URL itself (`?token=...`, checked against `WEBHOOK_TOKEN` in
  Script Properties) instead of true signature verification. This is
  weaker — treat it as a hobby-scale tradeoff, not a bank-grade one. If
  this grows into a real business, move the webhook receiver to a proper
  backend (e.g. a Cloud Function) that can verify Stripe's signature
  correctly, and have this script call that instead.

**Setup steps — done and verified end-to-end (in Stripe test mode):**
1. ✅ Stripe Product with two Prices ($7/mo, $49/yr) and a Payment Link for
   each — linked in `Sidebar.html`'s `STRIPE_LINKS` constant.
2. ✅ Web app deployment ("Execute as: Me," "Who has access: Anyone").
3. ✅ `WEBHOOK_TOKEN` set in Project Settings → Script Properties (not
   committed anywhere — value lives only in Script Properties).
4. ✅ Stripe webhook endpoint configured, subscribed to
   `checkout.session.completed`, `customer.subscription.updated`, and
   `customer.subscription.deleted`.
5. ✅ Full loop tested with a real Stripe test-mode purchase: paid via the
   Payment Link → webhook fired → license marked active → sidebar's
   upgrade banner disappeared and in-cell mode unlocked on reopen.

**Before switching Stripe from test mode to live mode**: rotate
`WEBHOOK_TOKEN` to a properly random value (not tied to anything guessable
like a name) in both Script Properties and the Stripe webhook URL — they
must match. Also swap the Payment Links in `Sidebar.html` for their live-mode
equivalents (test-mode links start with `buy.stripe.com/test_`).

## Repo layout
```
Code.gs          Server-side Apps Script logic
Sidebar.html     Sidebar UI (HTML Service)
appsscript.json  Manifest: scopes, runtime
README.md        This file
```
