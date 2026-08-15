/**
 * Sheets Bulk Image Importer — server-side Apps Script.
 *
 * Two insertion modes are supported (see README for the full tradeoff):
 *   "floating" — Sheet.insertImage(blob, col, row). Works straight from the
 *                 uploaded bytes, no Drive round-trip, anchored to a cell but
 *                 not a true cell VALUE (won't sort/filter with the row).
 *   "incell"   — SpreadsheetApp.newCellImage().setSourceUrl(url). This is the
 *                 real "image in cell" type (moves/sorts with the cell), but
 *                 the Apps Script API can only build it from a URL — never
 *                 from a blob — so local files are first uploaded to a Drive
 *                 folder and shared "anyone with the link" to get that URL.
 *                 Uploads go through the Advanced Drive Service (Drive API
 *                 v3, enabled in appsscript.json as the `Drive` symbol)
 *                 rather than the built-in DriveApp: DriveApp.createFolder()/
 *                 .createFile() need the full `drive` scope even for content
 *                 the app itself creates, while Drive.Files.create() via the
 *                 advanced service properly honors the much narrower
 *                 `drive.file` scope for exactly that case -- found live
 *                 while testing.
 *
 * Licensing: anchored mode is free; true in-cell mode requires a paid
 * license, checked server-side in insertImages(). See the "Licensing"
 * section below for how that's tracked and kept up to date from Stripe.
 */

const UPLOAD_FOLDER_NAME = 'Sheets Bulk Image Importer Uploads';
const ALLOWED_MIME_TYPES = ['image/png', 'image/jpeg', 'image/gif'];
const MAX_FILE_BYTES = 50 * 1024 * 1024; // Google Sheets' documented hard cap per image

// Sheet.insertImage(blob, ...) has its own, much stricter, undocumented-until-
// you-hit-it quota: found live while testing, not in Google's written docs.
const FLOATING_MAX_BYTES = 2 * 1024 * 1024;
const FLOATING_MAX_PIXELS = 1048576; // ~1024x1024

// True in-cell mode sends the original file's full base64 payload -- it
// can't downscale without defeating its own point (full-resolution in-cell
// images). The sidebar already warns/blocks above this size client-side;
// this is the server-side safety net in case that check is bypassed. A
// conservative, empirically-chosen margin (base64 inflation + large
// google.script.run payloads getting unreliable), not a documented Google
// limit -- tune if needed.
const INCELL_SAFE_MAX_BYTES = 20 * 1024 * 1024;

function onOpen(e) {
  SpreadsheetApp.getUi()
    .createMenu('Bulk Image Importer')
    .addItem('Open sidebar', 'showSidebar')
    .addToUi();
}

// Runs once when a user installs the add-on. Mirrors onOpen so the menu
// shows up immediately without waiting for the next natural sheet open.
function onInstall(e) {
  onOpen(e);
}

// Editor Add-ons need at least a trivial homepage card -- this is what
// renders in the add-on's side panel/launcher before the user has opened
// the sidebar from the menu. Declared in appsscript.json as
// addOns.common.homepageTrigger.
function onHomepage(e) {
  return buildHomepageCard();
}

function buildHomepageCard() {
  const openButton = CardService.newTextButton()
    .setText('Open Bulk Image Importer')
    .setOnClickAction(CardService.newAction().setFunctionName('showSidebarFromCard'));

  const section = CardService.newCardSection()
    .addWidget(CardService.newTextParagraph().setText(
      'Insert multiple images into this sheet at once — anchored to cells, ' +
      'or as true in-cell images that sort and filter with the row.'
    ))
    .addWidget(openButton);

  return CardService.newCardBuilder()
    .setHeader(CardService.newCardHeader().setTitle('Bulk Image Importer'))
    .addSection(section)
    .build();
}

// The homepage card's button can't call showSidebar() directly (Card
// Service actions are separate from the menu-driven flow), so this thin
// wrapper bridges the two and returns the ActionResponse Card Service
// expects back.
function showSidebarFromCard(e) {
  showSidebar();
  return CardService.newActionResponseBuilder().build();
}

function showSidebar() {
  const html = HtmlService.createHtmlOutputFromFile('Sidebar')
    .setTitle('Bulk Image Importer')
    .setWidth(360);
  SpreadsheetApp.getUi().showSidebar(html);
}

// ---------------------------------------------------------------------
// Licensing (Stripe-backed)
//
// True in-cell mode is the paid feature; anchored mode stays free forever.
// License state lives in Script Properties as one small JSON map
// (email -> record) rather than a separate Sheet/database, so this doesn't
// need any additional Drive/Sheets scope beyond what the app already has.
//
// Webhook note: Apps Script's doPost(e) does not expose arbitrary HTTP
// request headers, so Stripe's usual Stripe-Signature header can't be read
// here -- confirmed against Apps Script's actual behavior, not an
// oversight. As a substitute, the webhook URL itself carries a
// shared-secret query parameter (?token=...) checked against WEBHOOK_TOKEN
// in Script Properties. This is weaker than real HMAC signature
// verification (anyone who both learns the URL *and* the token could spoof
// a license). If this grows past a hobby scale, move the webhook receiver
// to a real backend (e.g. a Cloud Function) that can verify Stripe's
// signature properly, and have this script call that instead.
// ---------------------------------------------------------------------

const LICENSES_PROPERTY_KEY = 'LICENSES_V1';

function readLicenses_() {
  const raw = PropertiesService.getScriptProperties().getProperty(LICENSES_PROPERTY_KEY);
  return raw ? JSON.parse(raw) : {};
}

function writeLicenses_(licenses) {
  PropertiesService.getScriptProperties().setProperty(LICENSES_PROPERTY_KEY, JSON.stringify(licenses));
}

function isPaidUser_(email) {
  if (!email) return false;
  const licenses = readLicenses_();
  const record = licenses[email.toLowerCase()];
  return !!record && record.status === 'active';
}

/**
 * Called by the sidebar on load / mode switch to decide whether to show
 * the upgrade prompt for true in-cell mode.
 */
function getLicenseStatus() {
  const email = Session.getActiveUser().getEmail();
  return { paid: isPaidUser_(email), email: email };
}

/**
 * Stripe webhook receiver. To wire this up:
 *   1. Deploy > New deployment > Web app, "Execute as: Me",
 *      "Who has access: Anyone". Copy the resulting URL.
 *   2. In Project Settings > Script Properties, add WEBHOOK_TOKEN with a
 *      random secret value of your choosing -- never commit this value.
 *   3. In the Stripe Dashboard, add a webhook endpoint pointed at
 *      "<web app URL>?token=<the same secret>", subscribed to
 *      checkout.session.completed, customer.subscription.updated, and
 *      customer.subscription.deleted.
 */
function doPost(e) {
  const expectedToken = PropertiesService.getScriptProperties().getProperty('WEBHOOK_TOKEN');
  if (!expectedToken || !e.parameter || e.parameter.token !== expectedToken) {
    return ContentService.createTextOutput('Forbidden').setMimeType(ContentService.MimeType.TEXT);
  }

  let event;
  try {
    event = JSON.parse(e.postData.contents);
  } catch (err) {
    return ContentService.createTextOutput('Bad payload').setMimeType(ContentService.MimeType.TEXT);
  }

  const licenses = readLicenses_();

  if (event.type === 'checkout.session.completed') {
    const session = event.data.object;
    const email = (session.customer_details && session.customer_details.email) || session.customer_email;
    const customerId = session.customer;
    if (email) {
      const key = email.toLowerCase();
      licenses[key] = {
        status: 'active',
        customerId: customerId || (licenses[key] || {}).customerId || null,
        updatedAt: new Date().toISOString()
      };
      writeLicenses_(licenses);
    }
  } else if (event.type === 'customer.subscription.deleted' || event.type === 'customer.subscription.updated') {
    const subscription = event.data.object;
    const customerId = subscription.customer;
    const isActive = subscription.status === 'active' || subscription.status === 'trialing';
    Object.keys(licenses).forEach(function (key) {
      if (licenses[key].customerId === customerId) {
        licenses[key].status = isActive ? 'active' : 'canceled';
        licenses[key].updatedAt = new Date().toISOString();
      }
    });
    writeLicenses_(licenses);
  }

  return ContentService.createTextOutput('OK').setMimeType(ContentService.MimeType.TEXT);
}

/**
 * Called by the sidebar on load to prefill the starting cell with
 * whatever the user currently has selected in the sheet.
 */
function getActiveSelection() {
  const range = SpreadsheetApp.getActiveRange();
  const sheet = SpreadsheetApp.getActiveSheet();
  return {
    cell: range ? range.getCell(1, 1).getA1Notation() : 'A1',
    sheetName: sheet.getName()
  };
}

/**
 * Main entry point invoked from the sidebar via google.script.run.
 *
 * @param {Object} payload
 * @param {Array<{name:string, mimeType:string, base64:string}>} payload.images
 * @param {string} payload.startCell   e.g. "C3"
 * @param {string} payload.direction   "column" | "row"
 * @param {number} payload.spacing     cells to skip between images (0 = adjacent)
 * @param {string} payload.mode        "floating" | "incell"
 * @param {string} payload.sizeMode    "fit" | "fixed"
 * @param {number} payload.fixedWidth  px, used when sizeMode === "fixed"
 * @param {number} payload.fixedHeight px, used when sizeMode === "fixed"
 * @returns {Array<{name:string, status:string, message:string}>}
 */
function insertImages(payload) {
  const sheet = SpreadsheetApp.getActiveSheet();
  const results = [];

  if (payload.mode === 'incell' && !isPaidUser_(Session.getActiveUser().getEmail())) {
    throw new Error('True in-cell mode requires a paid license. Click "Upgrade" in the sidebar to unlock it -- anchored mode stays free.');
  }

  let start;
  try {
    start = parseA1(payload.startCell);
  } catch (e) {
    throw new Error('Starting cell "' + payload.startCell + '" is not a valid cell reference (e.g. "C3").');
  }

  const spacing = Math.max(0, Number(payload.spacing) || 0);
  const step = spacing + 1;

  (payload.images || []).forEach(function (img, index) {
    const targetRow = payload.direction === 'row' ? start.row : start.row + index * step;
    const targetCol = payload.direction === 'row' ? start.col + index * step : start.col;
    const label = img.name || ('Image ' + (index + 1));

    try {
      validateImage(img, payload.mode);
      ensureSheetSize(sheet, targetRow, targetCol);

      const blob = Utilities.newBlob(
        Utilities.base64Decode(img.base64),
        img.mimeType,
        img.name
      );

      const cell = sheet.getRange(targetRow, targetCol);

      if (payload.mode === 'incell') {
        insertAsCellImage(sheet, cell, blob, img, payload);
      } else {
        insertAsFloatingImage(sheet, blob, targetRow, targetCol, payload);
      }

      results.push({ name: label, status: 'success', message: 'Inserted at ' + cell.getA1Notation() });
    } catch (err) {
      results.push({ name: label, status: 'error', message: err.message || String(err) });
    }
  });

  return results;
}

function validateImage(img, mode) {
  if (!img.base64) throw new Error('File is empty or unreadable.');
  if (ALLOWED_MIME_TYPES.indexOf(img.mimeType) === -1) {
    throw new Error('Unsupported format "' + img.mimeType + '". Use PNG, JPG, or GIF.');
  }
  const approxBytes = Math.floor(img.base64.length * 0.75);
  if (approxBytes > MAX_FILE_BYTES) {
    throw new Error("File exceeds Google Sheets' 50MB per-image limit.");
  }
  // The sidebar downscales oversized images client-side before sending when
  // mode is "floating", so this should rarely fire -- it's a safety net for
  // when that step is skipped or fails, with a clearer message than Apps
  // Script's own "blob was too large" error.
  if (mode === 'floating' && approxBytes > FLOATING_MAX_BYTES) {
    throw new Error(
      'Anchored images are capped at 2MB by Apps Script (roughly 1 megapixel). ' +
      'This file is still too large after client-side resizing -- try a smaller ' +
      'source image, or switch to "True in-cell" mode, which is not subject to this limit.'
    );
  }
  // The sidebar already blocks oversized files client-side for in-cell
  // mode (since this mode can't downscale without losing the point of
  // preserving full resolution) -- this is the server-side safety net.
  if (mode === 'incell' && approxBytes > INCELL_SAFE_MAX_BYTES) {
    throw new Error(
      'This file is too large for true in-cell mode (~' + Math.round(approxBytes / (1024 * 1024)) +
      'MB, safety limit ~' + Math.round(INCELL_SAFE_MAX_BYTES / (1024 * 1024)) + 'MB). ' +
      'Try anchored mode, or use a smaller source image.'
    );
  }
}

function ensureSheetSize(sheet, row, col) {
  const maxRows = sheet.getMaxRows();
  const maxCols = sheet.getMaxColumns();
  if (row > maxRows) {
    sheet.insertRowsAfter(maxRows, row - maxRows);
  }
  if (col > maxCols) {
    sheet.insertColumnsAfter(maxCols, col - maxCols);
  }
}

function insertAsFloatingImage(sheet, blob, row, col, payload) {
  // Capture the cell's dimensions BEFORE inserting: Sheets auto-expands the
  // row (and sometimes column) to fit an image's native size the moment
  // it's inserted, so reading getColumnWidth/getRowHeight *after* would just
  // echo back that already-expanded size instead of the original cell --
  // which is exactly why "fit to cell" was rendering huge, found live.
  const originalColWidth = sheet.getColumnWidth(col);
  const originalRowHeight = sheet.getRowHeight(row);

  // insertImage() accepts a Blob directly -- no Drive upload required.
  const image = sheet.insertImage(blob, col, row);

  if (payload.sizeMode === 'fixed' && payload.fixedWidth && payload.fixedHeight) {
    image.setWidth(payload.fixedWidth).setHeight(payload.fixedHeight);
  } else {
    image.setWidth(originalColWidth).setHeight(originalRowHeight);
  }

  // Undo whatever auto-expand the insert triggered, in both modes -- an
  // anchored image floats over the grid independent of the cell's own size,
  // it doesn't need the row/column to grow to hold it.
  sheet.setRowHeight(row, originalRowHeight);
  sheet.setColumnWidth(col, originalColWidth);
}

function insertAsCellImage(sheet, cell, blob, img, payload) {
  // True in-cell images can only be built from a URL, so the file has to be
  // uploaded to Drive first. The folder is shared "anyone with the link" so
  // Sheets' image-rendering service can fetch it -- see README for the
  // privacy tradeoff this implies before using this mode on client work.
  const folderId = getOrCreateUploadFolder();
  const file = Drive.Files.create({ name: img.name || 'image', parents: [folderId] }, blob);
  Drive.Permissions.create({ role: 'reader', type: 'anyone' }, file.id);
  const url = 'https://drive.google.com/thumbnail?id=' + file.id + '&sz=w1000';

  const cellImage = SpreadsheetApp.newCellImage()
    .setSourceUrl(url)
    .setAltTextTitle(img.name || 'image')
    .build();

  // Writing to a protected range throws here; the caller's try/catch
  // turns that into a per-image error instead of aborting the batch.
  cell.setValue(cellImage);

  if (payload.sizeMode === 'fixed' && payload.fixedWidth && payload.fixedHeight) {
    // In-cell images always fill their cell, so "fixed size" means
    // resizing the cell itself rather than the image.
    sheet.setColumnWidth(cell.getColumn(), payload.fixedWidth);
    sheet.setRowHeight(cell.getRow(), payload.fixedHeight);
  }
}

function getOrCreateUploadFolder() {
  // drive.file scope only grants access to items the app itself created (or
  // the user explicitly opened with it), referenced by ID -- it does NOT
  // allow open-ended Drive search/listing calls like getFoldersByName(),
  // which need the much broader drive/drive.readonly scope. So instead of
  // searching for the folder each time, we create it once and remember its
  // ID per-user (UserProperties, not ScriptProperties -- each installer of
  // this add-on needs their own folder in their own Drive, not one shared
  // project-wide ID that only the first user could actually open).
  //
  // Uses the Advanced Drive Service (Drive.*) rather than DriveApp: only the
  // advanced service's Drive.Files.create() actually honors the narrow
  // drive.file scope for content the app creates -- DriveApp.createFolder()
  // demands the full `drive` scope regardless of who owns the item.
  const props = PropertiesService.getUserProperties();
  const savedId = props.getProperty('UPLOAD_FOLDER_ID');
  if (savedId) {
    try {
      Drive.Files.get(savedId, { fields: 'id' });
      return savedId;
    } catch (e) {
      // Folder was deleted or is otherwise inaccessible -- recreate below.
    }
  }
  const folder = Drive.Files.create({
    name: UPLOAD_FOLDER_NAME,
    mimeType: 'application/vnd.google-apps.folder'
  });
  props.setProperty('UPLOAD_FOLDER_ID', folder.id);
  return folder.id;
}

function parseA1(a1) {
  const match = /^([A-Za-z]+)([0-9]+)$/.exec((a1 || '').trim());
  if (!match) throw new Error('Invalid cell reference');
  return { col: columnLetterToIndex(match[1]), row: parseInt(match[2], 10) };
}

function columnLetterToIndex(letters) {
  let col = 0;
  letters = letters.toUpperCase();
  for (let i = 0; i < letters.length; i++) {
    col = col * 26 + (letters.charCodeAt(i) - 64);
  }
  return col;
}
