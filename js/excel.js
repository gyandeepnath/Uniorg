/**
 * UniOrg — excel.js
 * ==================
 * SheetJS spreadsheet parser.
 * Converts .xlsx / .xls / .csv files into ASCII table strings
 * ready to send to Claude for extraction.
 *
 * Uses SheetJS (XLSX) loaded from CDN on first call.
 * The CDN URL is: https://cdn.sheetjs.com/xlsx-latest/package/dist/xlsx.full.min.js
 *
 * Rules:
 *   - Never called directly by UI code — use UniOrg.extractor instead
 *   - Always returns plain text (ASCII table or CSV-like representation)
 *   - Adds context hints telling Claude what the sheet structure looks like
 *   - Trims empty rows / columns to reduce token count
 *   - Handles multi-sheet workbooks — processes all sheets
 *   - Never throws: returns { ok: false, error } on failure
 *
 * Exposes: UniOrg.excel = { parse }
 *
 * Events emitted (via UniOrg.events):
 *   excel:ready        {}
 *   excel:parse-start  { filename }
 *   excel:parse-done   { filename, sheetCount, rowCount }
 *   excel:parse-error  { filename, error }
 */

(function () {
  'use strict';

  // ── Guard ──────────────────────────────────────────────────────────────────
  if (typeof UniOrg === 'undefined') {
    console.error('[UniOrg] profile.js must be loaded before excel.js');
    return;
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  CONSTANTS
  // ══════════════════════════════════════════════════════════════════════════

  const SHEETJS_CDN = 'https://cdn.sheetjs.com/xlsx-latest/package/dist/xlsx.full.min.js';

  /**
   * Maximum rows per sheet to include in the text output.
   * Beyond this, the sheet is truncated with a note.
   * Keeps prompt size manageable for Claude.
   */
  const MAX_ROWS_PER_SHEET = 200;

  /**
   * Maximum columns per sheet.
   * Wide sheets (e.g. monthly calendars) are trimmed.
   */
  const MAX_COLS_PER_SHEET = 30;

  /** Max total characters in the returned text (safety cap). */
  const MAX_OUTPUT_CHARS = 24000;

  // ══════════════════════════════════════════════════════════════════════════
  //  SHEETJS LOADER
  // ══════════════════════════════════════════════════════════════════════════

  let _xlsxLoaded   = false;
  let _xlsxLoading  = false;
  let _loadPromise  = null;

  /**
   * Lazily load SheetJS from CDN.
   * Returns a promise that resolves when window.XLSX is available.
   * @returns {Promise<void>}
   */
  function _loadSheetJS() {
    if (_xlsxLoaded && window.XLSX) return Promise.resolve();
    if (_xlsxLoading && _loadPromise) return _loadPromise;

    _xlsxLoading = true;
    _loadPromise = new Promise((resolve, reject) => {
      // Check if already on page (loaded elsewhere)
      if (window.XLSX) {
        _xlsxLoaded  = true;
        _xlsxLoading = false;
        return resolve();
      }

      const script   = document.createElement('script');
      script.src     = SHEETJS_CDN;
      script.async   = true;
      script.onload  = () => {
        if (!window.XLSX) {
          reject(new Error('SheetJS loaded but window.XLSX is not defined'));
          return;
        }
        _xlsxLoaded  = true;
        _xlsxLoading = false;
        console.info('[UniOrg.excel] SheetJS loaded from CDN');
        resolve();
      };
      script.onerror = () => {
        _xlsxLoading = false;
        reject(new Error(
          'Could not load the spreadsheet reader. ' +
          'Check your internet connection and try again.'
        ));
      };
      document.head.appendChild(script);
    });

    return _loadPromise;
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  FILE → ARRAY BUFFER
  // ══════════════════════════════════════════════════════════════════════════

  /**
   * Read a File object into an ArrayBuffer.
   * @param {File} file
   * @returns {Promise<ArrayBuffer>}
   */
  function _readAsArrayBuffer(file) {
    return new Promise((resolve, reject) => {
      const reader  = new FileReader();
      reader.onload = e  => resolve(e.target.result);
      reader.onerror = () => reject(new Error(
        'Could not read the file. Make sure it is not corrupted or in use by another program.'
      ));
      reader.readAsArrayBuffer(file);
    });
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  SHEET → TEXT CONVERSION
  // ══════════════════════════════════════════════════════════════════════════

  /**
   * Convert a single worksheet to an ASCII table string.
   * Strips empty rows and columns. Truncates at MAX_ROWS/MAX_COLS.
   *
   * @param {Object}  ws         — SheetJS worksheet object
   * @param {string}  sheetName  — human-readable sheet name
   * @param {number}  sheetIdx   — 0-based index (for the context header)
   * @returns {string}
   */
  function _sheetToText(ws, sheetName, sheetIdx) {
    if (!ws || !ws['!ref']) {
      return `[Sheet "${sheetName}" is empty]`;
    }

    // Parse the sheet range
    const range   = window.XLSX.utils.decode_range(ws['!ref']);
    const minRow  = range.s.r;
    const maxRow  = Math.min(range.e.r, minRow + MAX_ROWS_PER_SHEET - 1);
    const minCol  = range.s.c;
    const maxCol  = Math.min(range.e.c, minCol + MAX_COLS_PER_SHEET - 1);

    const totalRows = range.e.r - range.s.r + 1;
    const totalCols = range.e.c - range.s.c + 1;

    // Build a 2D array of cell text values
    const grid = [];
    for (let R = minRow; R <= maxRow; R++) {
      const row = [];
      for (let C = minCol; C <= maxCol; C++) {
        const cellAddr = window.XLSX.utils.encode_cell({ r: R, c: C });
        const cell     = ws[cellAddr];
        row.push(_cellValue(cell));
      }
      grid.push(row);
    }

    // Remove fully-empty rows
    const nonEmptyRows = grid.filter(row => row.some(cell => cell !== ''));

    if (nonEmptyRows.length === 0) {
      return `[Sheet "${sheetName}" contains no visible data]`;
    }

    // Calculate column widths for alignment
    const colWidths = [];
    for (let C = 0; C < (nonEmptyRows[0] || []).length; C++) {
      let maxLen = 0;
      for (const row of nonEmptyRows) {
        if ((row[C] || '').length > maxLen) maxLen = row[C].length;
      }
      // Cap column width to keep output readable
      colWidths.push(Math.min(maxLen, 40));
    }

    // Build ASCII table rows
    const lines = [];
    for (const row of nonEmptyRows) {
      const cells = row.map((cell, i) => {
        const w = colWidths[i] || 10;
        return (cell || '').substring(0, w).padEnd(w);
      });
      lines.push('| ' + cells.join(' | ') + ' |');
    }

    // Separator line after first row (treat as header)
    const sep = '| ' + colWidths.map(w => '-'.repeat(w)).join(' | ') + ' |';
    if (lines.length > 1) {
      lines.splice(1, 0, sep);
    }

    // Build context header
    const truncatedNote = totalRows > MAX_ROWS_PER_SHEET
      ? ` [TRUNCATED: showing ${MAX_ROWS_PER_SHEET} of ${totalRows} rows]`
      : '';
    const colNote = totalCols > MAX_COLS_PER_SHEET
      ? ` [${MAX_COLS_PER_SHEET} of ${totalCols} columns shown]`
      : '';

    const header = [
      `--- Sheet ${sheetIdx + 1}: "${sheetName}"${truncatedNote}${colNote} ---`,
      `Rows: ${nonEmptyRows.length}  Columns: ${colWidths.length}`,
    ].join('\n');

    return header + '\n' + lines.join('\n');
  }

  /**
   * Extract a display value from a SheetJS cell object.
   * Handles dates, numbers, strings, booleans, formulas.
   * @param {Object|undefined} cell — SheetJS cell
   * @returns {string}
   */
  function _cellValue(cell) {
    if (!cell) return '';

    // Prefer formatted text (cell.w) — SheetJS applies number/date formats
    if (cell.w !== undefined && cell.w !== null) {
      return String(cell.w).trim();
    }

    // Fall back to raw value
    if (cell.v !== undefined && cell.v !== null) {
      if (cell.t === 'd') {
        // Date type — format as YYYY-MM-DD
        try {
          const d = new Date(cell.v);
          return d.toISOString().slice(0, 10);
        } catch (_) {
          return String(cell.v).trim();
        }
      }
      return String(cell.v).trim();
    }

    // Formula with no cached value
    if (cell.f) return `[formula: ${cell.f}]`;

    return '';
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  CSV PARSER (plain text — no SheetJS needed)
  // ══════════════════════════════════════════════════════════════════════════

  /**
   * Parse a CSV string into an ASCII table.
   * Used when the file is a plain .csv (no binary parsing needed).
   *
   * @param {string} csvText
   * @param {string} filename
   * @returns {string}
   */
  function _csvToText(csvText, filename) {
    const lines = csvText
      .split(/\r?\n/)
      .map(line => line.trim())
      .filter(line => line.length > 0);

    if (lines.length === 0) {
      return `[CSV file "${filename}" is empty]`;
    }

    const truncated = lines.length > MAX_ROWS_PER_SHEET;
    const toProcess = lines.slice(0, MAX_ROWS_PER_SHEET);

    // Parse CSV rows — handles quoted fields
    const rows = toProcess.map(line => _parseCSVLine(line));

    // Calculate column widths
    const colCount  = Math.max(...rows.map(r => r.length));
    const colWidths = [];
    for (let C = 0; C < Math.min(colCount, MAX_COLS_PER_SHEET); C++) {
      let maxLen = 0;
      for (const row of rows) {
        if ((row[C] || '').length > maxLen) maxLen = row[C].length;
      }
      colWidths.push(Math.min(maxLen, 40));
    }

    // Build table
    const tableLines = [];
    for (const row of rows) {
      const cells = colWidths.map((w, i) => (row[i] || '').substring(0, w).padEnd(w));
      tableLines.push('| ' + cells.join(' | ') + ' |');
    }

    const sep = '| ' + colWidths.map(w => '-'.repeat(w)).join(' | ') + ' |';
    if (tableLines.length > 1) tableLines.splice(1, 0, sep);

    const truncNote = truncated ? ` [TRUNCATED: showing ${MAX_ROWS_PER_SHEET} of ${lines.length} rows]` : '';
    const header = `--- CSV: "${filename}"${truncNote} ---\nRows: ${rows.length}  Columns: ${colWidths.length}`;

    return header + '\n' + tableLines.join('\n');
  }

  /**
   * Parse a single CSV line, respecting quoted fields.
   * @param {string} line
   * @returns {string[]}
   */
  function _parseCSVLine(line) {
    const fields = [];
    let current  = '';
    let inQuotes = false;

    for (let i = 0; i < line.length; i++) {
      const ch   = line[i];
      const next = line[i + 1];

      if (inQuotes) {
        if (ch === '"' && next === '"') {
          // Escaped quote
          current += '"';
          i++;
        } else if (ch === '"') {
          inQuotes = false;
        } else {
          current += ch;
        }
      } else {
        if (ch === '"') {
          inQuotes = true;
        } else if (ch === ',') {
          fields.push(current.trim());
          current = '';
        } else {
          current += ch;
        }
      }
    }
    fields.push(current.trim());
    return fields;
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  CONTEXT HINTS BUILDER
  // ══════════════════════════════════════════════════════════════════════════

  /**
   * Generates a plain-language preamble describing the spreadsheet structure.
   * This helps Claude understand what it is looking at before the raw table.
   *
   * @param {string}   filename
   * @param {string[]} sheetNames
   * @param {number}   totalRows   — across all sheets
   * @returns {string}
   */
  function _buildContextHints(filename, sheetNames, totalRows) {
    const sheetList = sheetNames.length === 1
      ? `one sheet named "${sheetNames[0]}"`
      : `${sheetNames.length} sheets: ${sheetNames.map(s => `"${s}"`).join(', ')}`;

    return [
      '=== SPREADSHEET CONTEXT ===',
      `File: ${filename}`,
      `Contains: ${sheetList}`,
      `Total data rows (approximate): ${totalRows}`,
      '',
      'Instructions for extraction:',
      '- Treat the first row of each sheet as column headers.',
      '- Look for columns containing: name, date, time, venue, duty, role, subject, exam, schedule.',
      '- Dates may appear in various formats — normalise to YYYY-MM-DD in output.',
      '- Empty cells mean "same as above" in many duty rosters — infer accordingly.',
      '- Each row may represent one exam slot, one duty assignment, or one timetable entry.',
      '- Extract all rows relevant to the target person based on their name, aliases, department, and role.',
      '=== END CONTEXT ===',
      '',
    ].join('\n');
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  PUBLIC PARSE FUNCTION
  // ══════════════════════════════════════════════════════════════════════════

  /**
   * Parse an Excel or CSV file and return it as structured text.
   *
   * @param {File}   file     — the File object from a file input or drop event
   * @param {Object} [opts]
   * @param {Function} [opts.onProgress] — (pct: number, msg: string) => void
   *
   * @returns {Promise<{
   *   ok:         boolean,
   *   text:       string,          — full ASCII table text to send to Claude
   *   sheetCount: number,
   *   rowCount:   number,
   *   filename:   string,
   *   error?:     string,          — plain-language error (only when ok: false)
   * }>}
   */
  async function parse(file, opts = {}) {
    const filename = (file && file.name) ? file.name : 'spreadsheet';
    const progress = typeof opts.onProgress === 'function' ? opts.onProgress : () => {};

    UniOrg.events.emit('excel:parse-start', { filename });

    try {
      // ── Step 1: File size check ────────────────────────────────────────────
      const maxBytes = (UNIORG_CONFIG.extraction.maxFileSizeMB || 50) * 1024 * 1024;
      if (file.size > maxBytes) {
        const mb = Math.round(file.size / (1024 * 1024) * 10) / 10;
        return _fail(filename, `The file is ${mb} MB. UniOrg accepts files up to ${UNIORG_CONFIG.extraction.maxFileSizeMB} MB.`);
      }

      progress(10, 'Reading file…');

      // ── Step 2: CSV fast path — no SheetJS needed ─────────────────────────
      const ext = filename.toLowerCase().split('.').pop();

      if (ext === 'csv') {
        progress(30, 'Parsing CSV…');

        const text = await _readAsText(file);
        progress(70, 'Building table…');

        const tableText = _csvToText(text, filename);
        const hints     = _buildContextHints(filename, ['Sheet1'], tableText.split('\n').length);
        const output    = _safeTruncate(hints + tableText);

        progress(100, 'Done.');

        const rowCount = (tableText.match(/^\|/gm) || []).length;

        UniOrg.events.emit('excel:parse-done', { filename, sheetCount: 1, rowCount });

        return {
          ok:         true,
          text:       output,
          sheetCount: 1,
          rowCount,
          filename,
        };
      }

      // ── Step 3: Load SheetJS for xlsx / xls ───────────────────────────────
      progress(15, 'Loading spreadsheet reader…');

      try {
        await _loadSheetJS();
      } catch (loadErr) {
        return _fail(filename, loadErr.message);
      }

      // ── Step 4: Read file as ArrayBuffer ──────────────────────────────────
      progress(25, 'Reading file…');

      let buffer;
      try {
        buffer = await _readAsArrayBuffer(file);
      } catch (readErr) {
        return _fail(filename, readErr.message);
      }

      // ── Step 5: Parse with SheetJS ────────────────────────────────────────
      progress(40, 'Parsing workbook…');

      let workbook;
      try {
        workbook = window.XLSX.read(buffer, {
          type:        'array',
          cellDates:   true,     // parse date cells as Date objects
          cellStyles:  false,    // skip styles to save memory
          cellFormula: false,    // skip formula objects
          dense:       false,
        });
      } catch (parseErr) {
        console.error('[UniOrg.excel] SheetJS parse error:', parseErr);
        return _fail(filename,
          'Could not read this spreadsheet. The file may be corrupted, password-protected, or in an unsupported format. ' +
          'Try saving it as .xlsx and re-uploading.'
        );
      }

      if (!workbook || !workbook.SheetNames || workbook.SheetNames.length === 0) {
        return _fail(filename, 'The workbook appears to be empty.');
      }

      // ── Step 6: Convert each sheet to text ────────────────────────────────
      progress(60, `Processing ${workbook.SheetNames.length} sheet(s)…`);

      const sheetTexts  = [];
      let   totalRows   = 0;

      for (let i = 0; i < workbook.SheetNames.length; i++) {
        const name = workbook.SheetNames[i];
        const ws   = workbook.Sheets[name];
        const text = _sheetToText(ws, name, i);
        sheetTexts.push(text);

        // Count non-empty rows (approximate from pipe count)
        const rows = (text.match(/^\|/gm) || []).length;
        totalRows += rows;

        progress(60 + Math.round((i + 1) / workbook.SheetNames.length * 25), `Processing "${name}"…`);
      }

      // ── Step 7: Combine and add context hints ─────────────────────────────
      progress(88, 'Finalising…');

      const hints  = _buildContextHints(filename, workbook.SheetNames, totalRows);
      const body   = sheetTexts.join('\n\n');
      const output = _safeTruncate(hints + body);

      progress(100, 'Done.');

      UniOrg.events.emit('excel:parse-done', {
        filename,
        sheetCount: workbook.SheetNames.length,
        rowCount:   totalRows,
      });

      return {
        ok:         true,
        text:       output,
        sheetCount: workbook.SheetNames.length,
        rowCount:   totalRows,
        filename,
      };

    } catch (unexpectedErr) {
      console.error('[UniOrg.excel] Unexpected error:', unexpectedErr);
      UniOrg.events.emit('excel:parse-error', { filename, error: unexpectedErr.message });
      return _fail(filename,
        'An unexpected error occurred while reading this spreadsheet. ' +
        'Try converting it to .csv and uploading again.'
      );
    }
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  HELPERS
  // ══════════════════════════════════════════════════════════════════════════

  /** Read a File as plain text. */
  function _readAsText(file) {
    return new Promise((resolve, reject) => {
      const reader   = new FileReader();
      reader.onload  = e => resolve(e.target.result);
      reader.onerror = () => reject(new Error('Could not read the CSV file.'));
      reader.readAsText(file, 'UTF-8');
    });
  }

  /**
   * Truncate the combined output text to MAX_OUTPUT_CHARS.
   * Appends a note so Claude knows the file was truncated.
   */
  function _safeTruncate(text) {
    if (text.length <= MAX_OUTPUT_CHARS) return text;
    const truncated = text.slice(0, MAX_OUTPUT_CHARS);
    return truncated + '\n\n[... file truncated — too large to show in full. Extract tasks from the portion above.]';
  }

  /** Build a standardised failure result. */
  function _fail(filename, errorMsg) {
    UniOrg.events.emit('excel:parse-error', { filename, error: errorMsg });
    return {
      ok:         false,
      text:       '',
      sheetCount: 0,
      rowCount:   0,
      filename,
      error:      errorMsg,
    };
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  PUBLIC INTERFACE
  // ══════════════════════════════════════════════════════════════════════════

  const excel = { parse };

  UniOrg.excel = excel;

  UniOrg.events.emit('excel:ready', {});

  console.info('%c◈ UniOrg — excel.js ready', 'color:#c9a84c;font-weight:bold');

})();
