'use strict';

// File uploads (receipts, datasheets, spreadsheets, statements, backups) are
// kept in memory and stored in the database, never written to disk loose.
//
// Upload forms use enctype="multipart/form-data", so the CSRF token travels in
// the X-CSRF-Token header or in a `_csrf` query parameter rather than the
// body: the CSRF check in app.js runs before the file is read.

const multer = require('multer');

const MB = 1024 * 1024;

/** upload(fieldName, maxMB) -> Express middleware that puts the file on req.file. */
function upload(field, maxMB = 25) {
  const handler = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: maxMB * MB, files: 1, fields: 50, fieldSize: 100 * 1024 },
  }).single(field);
  return (req, res, next) =>
    handler(req, res, (err) => {
      if (!err) return next();
      if (err.code === 'LIMIT_FILE_SIZE') {
        const e = new Error(`That file is larger than ${maxMB} MB.`);
        e.status = 413;
        e.expose = true;
        return next(e);
      }
      err.status = 400;
      next(err);
    });
}

/** Safe file name for a Content-Disposition header. */
function attachmentName(name, fallback = 'file') {
  const clean = String(name || '')
    .replace(/[\r\n"\\/]+/g, '_')
    .trim()
    .slice(0, 150);
  return clean || fallback;
}

function contentDisposition(kind, name) {
  const safe = attachmentName(name);
  const ascii = safe.replace(/[^\x20-\x7e]/g, '_');
  return `${kind}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(safe)}`;
}

module.exports = { upload, attachmentName, contentDisposition, MB };
