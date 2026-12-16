/**
 * UniOrg — extractor.js
 * ======================
 * The document intelligence pipeline.
 * Converts uploaded files → extracted tasks via Claude API.
 *
 * Supported file types:
 *   PDF (text-based)   — PDF.js text extraction (up to 12 pages)
 *   PDF (scanned)      — If extracted text < MIN_TEXT_LENGTH chars,
 *                        automatically switches to vision mode:
 *                        renders pages to <canvas> → base64 JPEG → Claude vision
 *   Images (JPG, PNG)  — Direct base64 encoding → Claude vision
 *   Excel / CSV        — Delegated to UniOrg.excel.parse() → ASCII table
 *   Word (.docx)       — Basic XML text extraction (recommend PDF for best results)
 *
 * Pipeline steps (Section 11 of Master Project Document):
 *   1.  File received
 *   2.  File type detected
 *   3.  Hash generated + duplicate check
 *   4.  Text extracted or image rendered
 *   5.  Extraction prompt built from full user profile
 *   6.  API call routed per mode (personal / team_individual / team_shared)
 *   7.  Response parsed → JSON array of tasks
 *   8.  Confidence scored: high → dashboard, medium → ⚠ flag, low → Review Queue
 *   9.  Amendment check (if prior documents exist)
 *  10.  Visibility prompt surfaced to uploader
 *  11.  Tasks saved via UniOrg.api
 *  12.  Dashboard updated
 *
 * Uses:
 *   window.UniOrg         — namespace
 *   UniOrg.profile        — all 5 onboarding steps for prompt building
 *   UniOrg.api            — tasks.bulkCreate, documents.create/update
 *   UniOrg.excel          — spreadsheet parsing (excel.js)
 *   UNIORG_CONFIG         — model, maxTokens, maxPages, minTextLength, maxFileSizeMB
 *
 * PDF.js loaded lazily from CDN on first PDF parse:
 *   https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.min.js
 *   Worker: https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js
 *
 * Events emitted (via UniOrg.events):
 *   extraction:progress   { pct: number, message: string, docId: string }
 *   extraction:done       { tasks: Task[], document: Document, docId: string }
 *   extraction:error      { error: string, docId: string, recoverable: boolean }
 *   extraction:duplicate  { filename: string, firstSeen: string }
 *   extraction:amendment  { docId: string, previousDocId: string, changes: object[] }
 *
 * Exposes: UniOrg.extractor = { extract, hashFile, isSupported }
 */

(function () {
  'use strict';

  // ── Guards ─────────────────────────────────────────────────────────────────
  if (typeof UniOrg === 'undefined') {
    console.error('[UniOrg] profile.js must be loaded before extractor.js');
    return;
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  CONSTANTS
  // ══════════════════════════════════════════════════════════════════════════

  const PDFJS_CDN        = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.min.js';
  const PDFJS_WORKER_CDN = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';

  /** UniOrg's server-side AI function. It holds the shared key. */
  const EDGE_EXTRACT_URL = `${UNIORG_CONFIG.supabaseUrl}/functions/v1/extract-tasks`;

  const MAX_TOK   = UNIORG_CONFIG.extraction.maxTokens;
  const MAX_PAGES = UNIORG_CONFIG.extraction.maxPages;
  const MIN_TEXT  = UNIORG_CONFIG.extraction.minTextLength;
  const MAX_MB    = UNIORG_CONFIG.extraction.maxFileSizeMB;

  /** Vision JPEG quality (0.0–1.0). Lower = smaller payload. */
  const VISION_JPEG_QUALITY = 0.78;

  /** Canvas render scale for scanned PDFs. Higher = better OCR accuracy. */
  const VISION_SCALE = 1.6;

  /** Supported MIME types / extensions. */
  const SUPPORTED = {
    'application/pdf':                                   'pdf',
    'image/jpeg':                                        'image',
    'image/jpg':                                         'image',
    'image/png':                                         'image',
    'image/webp':                                        'image',
    'text/plain':                                        'text',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'excel',
    'application/vnd.ms-excel':                          'excel',
    'text/csv':                                          'excel',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'word',
  };

  const EXT_MAP = {
    pdf:  'pdf',
    jpg:  'image',
    jpeg: 'image',
    png:  'image',
    webp: 'image',
    txt:  'text',
    xlsx: 'excel',
    xls:  'excel',
    csv:  'excel',
    docx: 'word',
  };

  // ══════════════════════════════════════════════════════════════════════════
  //  STATE
  // ══════════════════════════════════════════════════════════════════════════

  let _pdfJSLoaded  = false;
  let _pdfJSLoading = false;
  let _pdfLoadProm  = null;

  /** Set of file hashes already extracted (in this session). */

  // ══════════════════════════════════════════════════════════════════════════
  //  FILE TYPE DETECTION
  // ══════════════════════════════════════════════════════════════════════════

  /**
   * Detect the UniOrg file type from a File object.
   * Returns 'pdf' | 'image' | 'excel' | 'word' | null
   * @param {File} file
   * @returns {string|null}
   */
  function _detectType(file) {
    if (!file) return null;

    // Try MIME type first
    if (file.type && SUPPORTED[file.type]) return SUPPORTED[file.type];

    // Fall back to extension
    const ext = (file.name || '').toLowerCase().split('.').pop();
    return EXT_MAP[ext] || null;
  }

  /**
   * Returns true if UniOrg supports this file for extraction.
   * @param {File} file
   * @returns {boolean}
   */
  function isSupported(file) {
    return _detectType(file) !== null;
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  FILE HASHING (DUPLICATE DETECTION)
  // ══════════════════════════════════════════════════════════════════════════

  /**
   * Generate a SHA-256 hash of the file content as a hex string.
   * Used for duplicate detection before extraction begins.
   * @param {File} file
   * @returns {Promise<string>} hex hash string
   */
  async function hashFile(file) {
    try {
      const buffer = await file.arrayBuffer();
      const digest = await crypto.subtle.digest('SHA-256', buffer);
      return Array.from(new Uint8Array(digest))
        .map(b => b.toString(16).padStart(2, '0'))
        .join('');
    } catch (err) {
      console.warn('[UniOrg.extractor] Hash error:', err);
      // Fallback: use size + name + lastModified (not collision-proof, but functional)
      return `${file.size}-${file.name}-${file.lastModified}`;
    }
  }

  /**
   * Check if a file hash already exists in saved documents.
   * Returns the existing document if found, null otherwise.
   * @param {string} hash
   * @returns {Promise<Object|null>}
   */
  async function _checkDuplicate(hash) {
    // Only a document that was read successfully counts as a duplicate. A
    // document that failed (no AI, offline, ...) can be uploaded again and
    // its record is reused, so the list doesn't fill with failed copies.
    if (!UniOrg.api) return null;
    try {
      const same = (await UniOrg.api.documents.getAll()).filter(d => d.file_hash === hash);
      const done = same.find(d => d.status === 'done');
      if (done) return { duplicate: done };
      const earlier = same.find(d => d.status === 'failed' || d.status === 'extracting' || d.status === 'pending');
      return earlier ? { retry: earlier } : null;
    } catch (_) {
      return null;
    }
  }

  // ── Files kept for "Try again" ─────────────────────────────────────────────
  // When reading a document fails, the file is kept in this browser
  // (IndexedDB) so the person can try again without finding it again.
  const _memFiles = new Map();
  function _idb() {
    return new Promise((resolve) => {
      try {
        if (typeof indexedDB === 'undefined') return resolve(null);
        const req = indexedDB.open('uniorg-files', 1);
        req.onupgradeneeded = () => { req.result.createObjectStore('files'); };
        req.onsuccess = () => resolve(req.result);
        req.onerror   = () => resolve(null);
      } catch (_) { resolve(null); }
    });
  }
  async function _keepFile(docId, file) {
    _memFiles.set(docId, file);
    const db = await _idb(); if (!db) return;
    try {
      await new Promise((res) => {
        const tx = db.transaction('files', 'readwrite');
        tx.objectStore('files').put({ name: file.name, type: file.type, blob: file }, docId);
        tx.oncomplete = res; tx.onerror = res; tx.onabort = res;
      });
    } catch (_) {}
  }
  async function _takeFile(docId) {
    if (_memFiles.has(docId)) return _memFiles.get(docId);
    const db = await _idb(); if (!db) return null;
    try {
      const rec = await new Promise((res) => {
        const r = db.transaction('files').objectStore('files').get(docId);
        r.onsuccess = () => res(r.result || null); r.onerror = () => res(null);
      });
      if (!rec || !rec.blob) return null;
      return new File([rec.blob], rec.name, { type: rec.type || rec.blob.type || '' });
    } catch (_) { return null; }
  }
  async function _dropFile(docId) {
    _memFiles.delete(docId);
    const db = await _idb(); if (!db) return;
    try {
      await new Promise((res) => {
        const tx = db.transaction('files', 'readwrite');
        tx.objectStore('files').delete(docId);
        tx.oncomplete = res; tx.onerror = res; tx.onabort = res;
      });
    } catch (_) {}
  }

  /** Whether "Try again" can run without asking for the file again. */
  async function canRetry(docId) { return !!(await _takeFile(docId)); }

  /** Read a failed document again. Returns the same result as extract(). */
  async function retry(docId, opts) {
    const file = await _takeFile(docId);
    if (!file) return { ok: false, needsFile: true, error: 'Please choose the file again to try once more.' };
    return extract(file, opts);
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  PDF.JS LOADER
  // ══════════════════════════════════════════════════════════════════════════

  function _loadPDFJS() {
    if (_pdfJSLoaded && window.pdfjsLib) return Promise.resolve();
    if (_pdfJSLoading && _pdfLoadProm) return _pdfLoadProm;

    _pdfJSLoading = true;
    _pdfLoadProm  = new Promise((resolve, reject) => {
      if (window.pdfjsLib) {
        _pdfJSLoaded  = true;
        _pdfJSLoading = false;
        _configurePDFWorker();
        return resolve();
      }

      const script   = document.createElement('script');
      script.src     = PDFJS_CDN;
      script.async   = true;
      script.onload  = () => {
        if (!window.pdfjsLib) {
          return reject(new Error('PDF reader loaded but failed to initialise.'));
        }
        _pdfJSLoaded  = true;
        _pdfJSLoading = false;
        _configurePDFWorker();
        console.info('[UniOrg.extractor] PDF.js loaded');
        resolve();
      };
      script.onerror = () => {
        _pdfJSLoading = false;
        reject(new Error(
          'Could not load the PDF reader. Check your internet connection and try again.'
        ));
      };
      document.head.appendChild(script);
    });

    return _pdfLoadProm;
  }

  function _configurePDFWorker() {
    if (window.pdfjsLib && window.pdfjsLib.GlobalWorkerOptions) {
      window.pdfjsLib.GlobalWorkerOptions.workerSrc = PDFJS_WORKER_CDN;
    }
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  PDF TEXT EXTRACTION
  // ══════════════════════════════════════════════════════════════════════════

  /**
   * Extract text from a PDF file using PDF.js.
   * Returns text content string. If it is too short (< MIN_TEXT chars after
   * stripping whitespace), the caller switches to vision mode.
   *
   * @param {ArrayBuffer}  buffer
   * @param {Function}     onProgress  (pct, msg) => void
   * @returns {Promise<{ text: string, pageCount: number }>}
   */
  async function _extractPDFText(buffer, onProgress) {
    const loadingTask = window.pdfjsLib.getDocument({ data: buffer });
    const pdf         = await loadingTask.promise;
    const numPages    = Math.min(pdf.numPages, MAX_PAGES);
    const textParts   = [];

    for (let p = 1; p <= numPages; p++) {
      const page    = await pdf.getPage(p);
      const content = await page.getTextContent();
      const pageText = content.items
        .map(item => item.str)
        .join(' ')
        .replace(/\s{3,}/g, '  ');

      if (pageText.trim()) {
        textParts.push(`--- Page ${p} ---\n${pageText.trim()}`);
      }

      onProgress(
        20 + Math.round((p / numPages) * 30),
        `Extracting text from page ${p} of ${numPages}…`
      );
    }

    return {
      text:      textParts.join('\n\n'),
      pageCount: pdf.numPages,
    };
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  PDF VISION RENDERING (SCANNED PAGES)
  // ══════════════════════════════════════════════════════════════════════════

  /**
   * Render PDF pages to base64 JPEG images for Claude vision API.
   * Used when text extraction yields < MIN_TEXT characters
   * (i.e. the PDF is a scanned image, not text-based).
   *
   * @param {ArrayBuffer} buffer
   * @param {Function}    onProgress (pct, msg) => void
   * @returns {Promise<{ images: string[], pageCount: number }>}
   *   images: array of base64 JPEG strings (without data: prefix)
   */
  async function _renderPDFToImages(buffer, onProgress) {
    const loadingTask = window.pdfjsLib.getDocument({ data: buffer });
    const pdf         = await loadingTask.promise;
    const numPages    = Math.min(pdf.numPages, MAX_PAGES);
    const images      = [];
    const canvas      = document.createElement('canvas');
    const ctx         = canvas.getContext('2d');

    for (let p = 1; p <= numPages; p++) {
      const page     = await pdf.getPage(p);
      const viewport = page.getViewport({ scale: VISION_SCALE });

      canvas.width  = viewport.width;
      canvas.height = viewport.height;

      // Clear canvas between pages
      ctx.clearRect(0, 0, canvas.width, canvas.height);

      await page.render({ canvasContext: ctx, viewport }).promise;

      // Export as JPEG
      const dataURL = canvas.toDataURL('image/jpeg', VISION_JPEG_QUALITY);
      // Strip "data:image/jpeg;base64," prefix
      const base64  = dataURL.split(',')[1];
      images.push(base64);

      onProgress(
        20 + Math.round((p / numPages) * 35),
        `Rendering scanned page ${p} of ${numPages}…`
      );
    }

    // Clean up canvas
    canvas.width  = 0;
    canvas.height = 0;

    return { images, pageCount: pdf.numPages };
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  IMAGE → BASE64
  // ══════════════════════════════════════════════════════════════════════════

  /**
   * Read an image File and return its base64 content and media type.
   * @param {File} file
   * @returns {Promise<{ base64: string, mediaType: string }>}
   */
  function _imageToBase64(file) {
    return new Promise((resolve, reject) => {
      const reader   = new FileReader();
      reader.onload  = e => {
        const dataURL   = e.target.result;
        const [header, base64] = dataURL.split(',');
        const mediaType = header.match(/data:([^;]+)/)?.[1] || 'image/jpeg';
        resolve({ base64, mediaType });
      };
      reader.onerror = () => reject(new Error('Could not read the image file.'));
      reader.readAsDataURL(file);
    });
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  WORD (.DOCX) TEXT EXTRACTION
  //  Basic XML extraction — just unzips and reads word/document.xml.
  //  Recommend PDF for best results (noted in UI via api-setup).
  // ══════════════════════════════════════════════════════════════════════════

  /**
   * Extract plain text from a .docx file by parsing the internal XML.
   * Does not require any external library.
   * @param {File} file
   * @returns {Promise<string>}
   */
  async function _extractDocxText(file) {
    // .docx files are ZIP archives. We use a minimal unzip approach.
    // If JSZip is available on the page, use it. Otherwise, use a fetch-based trick.
    try {
      const buffer = await file.arrayBuffer();
      const bytes  = new Uint8Array(buffer);

      // Look for the PK ZIP signature
      if (bytes[0] !== 0x50 || bytes[1] !== 0x4B) {
        throw new Error('File does not appear to be a valid .docx file.');
      }

      // Use a basic approach: search the binary for the XML content region
      // This is intentionally simple — recommend PDF for complex documents.
      const decoder    = new TextDecoder('utf-8', { fatal: false });
      const fullText   = decoder.decode(buffer);

      // Extract text from <w:t> tags (Word text run elements)
      const textRuns   = [];
      const wTRegex    = /<w:t[^>]*>([^<]*)<\/w:t>/g;
      let   match;

      while ((match = wTRegex.exec(fullText)) !== null) {
        if (match[1] && match[1].trim()) {
          textRuns.push(match[1]);
        }
      }

      if (textRuns.length === 0) {
        return '[Word document extracted — no readable text found. For best results, convert to PDF and re-upload.]';
      }

      // Join runs with space, collapse multiple spaces
      const extracted = textRuns.join(' ').replace(/\s{3,}/g, '  ');

      return `[Extracted from Word document — limited formatting. PDF recommended for best results.]\n\n${extracted}`;

    } catch (err) {
      console.warn('[UniOrg.extractor] DOCX extraction error:', err);
      return '[Word document could not be fully read. Please convert to PDF for best extraction results.]';
    }
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  EXTRACTION PROMPT BUILDER
  //  Implements Section 12 of the Master Project Document exactly.
  // ══════════════════════════════════════════════════════════════════════════

  /**
   * Build the complete system prompt for Claude, populated from the
   * user's full 5-step onboarding profile.
   *
   * @returns {string} the system prompt string
   */
  function _buildSystemPrompt() {
    const p = UniOrg.profile.get();

    // ── Name and designation ───────────────────────────────────────────────
    const fullName    = p.fullName    || 'the faculty member';
    const title       = p.title       ? `${p.title} ` : '';
    const programme   = p.programme   || 'their programme';
    const department  = p.department  || 'their department';
    const institution = p._institutionName || 'their institution';

    // ── Responsibilities list ──────────────────────────────────────────────
    const RESP_LABELS = {
      teaching:               'Teaching',
      examinationDuty:        'Examination duty',
      invigilation:           'Invigilation',
      administrativeWork:     'Administrative work',
      coordination:           'Coordination',
      studentManagement:      'Student management',
      mentorship:             'Mentorship',
      crossDepartmental:      'Cross-departmental work',
      syllabusManagement:     'Syllabus management',
      batchManagement:        'Batch management',
      classManagement:        'Class management',
      internalMarks:          'Internal marks',
      attendance:             'Attendance management',
      vivaConducting:         'Viva conducting',
      practicalSupervision:   'Practical supervision',
      questionPaperSetting:   'Question paper setting',
      resultCompilation:      'Result compilation',
      externalExaminerHosting:'External examiner hosting',
      feeCollectionDuty:      'Fee collection duty',
      timetableCoordination:  'Timetable coordination',
      committeeMembership:    'Committee membership',
    };

    const activeResp = UniOrg.profile.activeResponsibilities()
      .map(key => RESP_LABELS[key] || key)
      .filter(Boolean);

    const respList = activeResp.length > 0
      ? activeResp.map(r => `  - ${r}`).join('\n')
      : '  - All general faculty responsibilities';

    // ── All name aliases ───────────────────────────────────────────────────
    const aliases = UniOrg.profile.allAliases();
    const aliasList = aliases.length > 0
      ? aliases.map(a => `"${a}"`).join(', ')
      : `"${fullName}"`;

    // ── Subjects and course codes ──────────────────────────────────────────
    const subjects    = (p.subjects    || []).join(', ') || 'not specified';
    const courseCodes = (p.courseCodes || []).join(', ') || 'not specified';
    const semesters   = (p.semestersTaught || []).join(', ') || 'not specified';

    // ── Institution vocabulary ─────────────────────────────────────────────
    // AdtU default vocabulary (from Section 12 of Master Project Document)
    const ADTU_VOCAB = [
      'sessional', 'viva', 'practical exam', 'CoE circular',
      'admit card', 'internal marks', 'attendance register',
      'duty roster', 'examination committee', 'BOPT', 'MOPT',
      'contact lens', 'clinical optics', 'binocular vision',
      'low vision rehabilitation', 'dispensing optics',
      'ocular disease', 'Faculty of Allied and Healthcare Sciences',
      'FOPS', 'UG-IV', 'even semester', 'odd semester',
      'deputycontroller', 'programme head', 'HoD', 'external examiner',
      'invigilator', 'faculty in charge', 'officer in charge',
      'basic life saving skills', 'applied optometry',
      'geriatric eye care',
    ];

    // Collaborators from intelligence step
    const collabs = (p.intelligence?.collaborators || []).join(', ') || 'not specified';

    // Weekly rhythm context
    const rhythm = p.intelligence?.weeklyRhythm || '';

    // ── Today's date, so dates without a year and words like "next Monday" resolve ──
    const now = new Date();
    const todayLong = now.toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
    const todayIso  = UniOrg.dates.today();

    // ── Assemble prompt ────────────────────────────────────────────────────
    return `You are extracting tasks for ${title}${fullName}, a faculty member in the ${programme} programme at ${institution}, ${department}.

Today is ${todayLong} (${todayIso}). When a date in the document has no year, use the nearest such date that is not more than two months in the past. Resolve words like "tomorrow" or "next Monday" from today. Write every deadline as YYYY-MM-DD.

This person is responsible for:
${respList}

They teach:
  Subjects: ${subjects}
  Course codes: ${courseCodes}
  Semesters: ${semesters}

Extract every task, duty, deadline, and obligation relevant to this person from the document below.
Include tasks addressed to their department, programme, or role — even if their name is not explicitly mentioned.

Name variations to match (in the document, this person's name may appear as any of these):
${aliasList}

Regular collaborators (names that may appear alongside this person's duties):
${collabs}

${rhythm ? `Weekly rhythm context (helps with scheduling inference):\n"${rhythm}"\n` : ''}
Distinguish between these involvement types and tag each extracted task accurately:
  - directly_conducts  (they run this themselves)
  - coordinates        (they organise it for others)
  - invigilates        (they supervise / support someone else's activity)
  - awareness          (their department or role needs to know, but no direct action from them)

Institution-specific vocabulary to recognise (treat these as task-relevant terms):
${ADTU_VOCAB.join(', ')}

EXTRACTION RULES:
1. Extract ALL tasks relevant to this person — do not omit anything relevant.
2. If a date appears without a year, assume the current academic year.
3. If time is mentioned (e.g. "9 AM"), include it in the "time" field.
4. If a venue / room / hall is mentioned, include it in the "venue" field.
5. If a task involves other people (co-invigilators, co-coordinators), list their names in "involved_with".
6. Confidence rules:
   - high:   task explicitly names this person OR their role+department with a specific date
   - medium: task names this person's department/programme without a specific name
   - low:    inferred from context, role, or general circular
7. Set visibility_suggestion to:
   - "private"     if only relevant to this person specifically
   - "department"  if relevant to their whole department
   - "programme"   if relevant to their programme
   - "institution" if relevant to the whole institution

Return a JSON array ONLY. No preamble, no explanation, no markdown fences.
Each item must strictly follow this schema:

[
  {
    "title": "string — short task description",
    "type": "exam" | "admin" | "teaching" | "coordination" | "invigilation" | "other",
    "involvement": "directly_conducts" | "coordinates" | "invigilates" | "awareness",
    "date": "YYYY-MM-DD or null",
    "deadline": "YYYY-MM-DD or null",
    "time": "HH:MM (24h) or null",
    "venue": "string or null",
    "involved_with": ["name1", "name2"],
    "visibility_suggestion": "private" | "department" | "programme" | "institution",
    "confidence": "high" | "medium" | "low",
    "confidence_reason": "one sentence explaining why this confidence level was assigned",
    "source_text": "the verbatim passage in the document that prompted this extraction",
    "notes": "string or null"
  }
]

If no relevant tasks are found, return an empty array: []`;
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  API CALL ROUTING
  // ══════════════════════════════════════════════════════════════════════════

  /**
   * Every AI call goes through UniOrg's own server (the extract-tasks edge
   * function), which holds one shared key. Nobody needs a key of their own.
   *
   * @param {Object[]} messages — Claude messages array
   * @param {string}   systemPrompt
   * @returns {Promise<string>} raw response text from Claude
   */
  async function _callClaude(messages, systemPrompt) {
    return _ask({ mode: 'extract', system: systemPrompt, messages, max_tokens: MAX_TOK });
  }

  /**
   * Send one request to the extract-tasks edge function.
   * Throws an Error whose .code is the server's code (ai_not_configured,
   * cap_reached, daily_limit, busy, too_large, auth, offline, ...).
   */
  async function _ask(body) {
    function fail(msg, code) { const e = new Error(msg); e.code = code; return e; }
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      throw fail('You are offline. Connect to the internet to use AI reading.', 'offline');
    }
    const client = UniOrg.getSupabase && UniOrg.getSupabase();
    if (!client) throw fail('Not connected. Check your internet connection and try again.', 'offline');
    const { data: sess } = await client.auth.getSession();
    const token = sess && sess.session && sess.session.access_token;
    if (!token) throw fail('Your session has ended. Please sign in again.', 'auth');

    let response;
    try {
      response = await fetch(EDGE_EXTRACT_URL, {
        method:  'POST',
        headers: {
          'Content-Type':  'application/json',
          'Authorization': 'Bearer ' + token,
          'apikey':        UNIORG_CONFIG.supabaseKey,
        },
        body: JSON.stringify(body),
      });
    } catch (_) {
      throw fail('Could not reach UniOrg\'s server. Check your connection and try again.', 'offline');
    }

    if (!response.ok) {
      const errData = await response.json().catch(() => ({}));
      throw fail(
        (errData && errData.error) || ('The AI service had a problem (' + response.status + '). Please try again.'),
        (errData && errData.code) || 'server'
      );
    }
    const data = await response.json().catch(() => ({}));
    return (data && data.text) || '';
  }

  /**
   * Short AI call used by quick add, manual entry and the briefing.
   * @returns {Promise<string>} the answer text
   */
  async function ask(systemPrompt, userMessage, maxTokens) {
    return _ask({
      mode: 'parse',
      system: systemPrompt,
      messages: [{ role: 'user', content: userMessage }],
      max_tokens: maxTokens || 800,
    });
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  RESPONSE PARSER
  // ══════════════════════════════════════════════════════════════════════════

  /**
   * Parse Claude's JSON response into a validated array of task objects.
   * Handles markdown fences, whitespace, and partial JSON gracefully.
   *
   * @param {string} raw — raw text response from Claude
   * @returns {Object[]} array of task objects (may be empty)
   */
  function _parseResponse(raw) {
    if (!raw || typeof raw !== 'string') return [];

    let cleaned = raw.trim();

    // Strip markdown code fences if present
    cleaned = cleaned.replace(/^```(?:json)?\s*/i, '').replace(/\s*```\s*$/, '').trim();

    // Find the JSON array boundaries
    const start = cleaned.indexOf('[');
    const end   = cleaned.lastIndexOf(']');

    if (start === -1 || end === -1 || end < start) {
      console.warn('[UniOrg.extractor] No JSON array found in response:', cleaned.slice(0, 200));
      return [];
    }

    const jsonStr = cleaned.slice(start, end + 1);

    try {
      const parsed = JSON.parse(jsonStr);
      if (!Array.isArray(parsed)) return [];

      // Validate and normalise each task
      return parsed
        .filter(item => item && typeof item === 'object' && item.title)
        .map(_normaliseTask);

    } catch (parseErr) {
      console.warn('[UniOrg.extractor] JSON parse error:', parseErr.message);
      // Try to recover partial array
      return _recoverPartialJSON(jsonStr);
    }
  }

  /**
   * Attempt to recover individual objects from a partially valid JSON array.
   * Useful when Claude produces a very large array and the JSON is cut off.
   * @param {string} jsonStr
   * @returns {Object[]}
   */
  function _recoverPartialJSON(jsonStr) {
    const objects = [];
    const objRegex = /\{[^{}]*\}/g;
    let match;

    while ((match = objRegex.exec(jsonStr)) !== null) {
      try {
        const obj = JSON.parse(match[0]);
        if (obj && obj.title) {
          objects.push(_normaliseTask(obj));
        }
      } catch (_) {
        // Skip malformed object
      }
    }

    if (objects.length > 0) {
      console.info(`[UniOrg.extractor] Recovered ${objects.length} tasks from partial JSON`);
    }

    return objects;
  }

  /**
   * Normalise a task object from Claude's response into the UniOrg task shape.
   * Fills in missing fields with sensible defaults.
   * Maps Claude's field names to UniOrg's api.js task schema.
   *
   * @param {Object} raw — raw Claude task object
   * @returns {Object} normalised UniOrg task
   */
  function _normaliseTask(raw) {
    // Map Claude types to UniOrg types
    const TYPE_MAP = {
      exam:           'exam',
      admin:          'admin',
      teaching:       'class',
      coordination:   'other',
      invigilation:   'exam',
      other:          'other',
    };

    // Map confidence to priority
    const CONF_TO_PRIORITY = {
      high:   'high',
      medium: 'medium',
      low:    'low',
    };

    // The model may answer "high", "High" or a number such as 0.9.
    let confidence = raw.confidence;
    if (typeof confidence === 'number' && isFinite(confidence)) {
      confidence = confidence >= 0.8 ? 'high' : confidence >= 0.5 ? 'medium' : 'low';
    }
    confidence = String(confidence || 'medium').toLowerCase().trim();
    if (!CONF_TO_PRIORITY[confidence]) confidence = 'medium';
    const involvement  = raw.involvement || 'directly_conducts';
    const type         = TYPE_MAP[raw.type] || 'other';

    return {
      // Core fields (api.js task schema)
      title:         (raw.title || '').trim().slice(0, 250),
      description:   raw.notes  || '',
      type,
      priority:      CONF_TO_PRIORITY[String(raw.priority || '').toLowerCase()] || CONF_TO_PRIORITY[confidence] || 'medium',
      status:        'pending',
      deadline:      _normaliseDate(raw.deadline || raw.date),
      deadline_time: _normaliseTime(raw.time),
      venue:         raw.venue  || '',
      notes:         raw.notes  || '',
      tags:          _buildTags(raw),
      source:        'extracted',
      confidence:    confidence === 'high' ? 1.0 : confidence === 'medium' ? 0.65 : 0.35,
      involvement:   ['directly_conducts','coordinates','invigilates','awareness'].indexOf(involvement) !== -1
                       ? involvement : null,

      // Extraction metadata (stored in ai_raw field as JSON)
      ai_raw: JSON.stringify({
        involvement,
        visibility_suggestion: raw.visibility_suggestion || 'private',
        confidence_reason:     raw.confidence_reason     || '',
        source_text:           raw.source_text           || '',
        involved_with:         raw.involved_with         || [],
        raw_type:              raw.type || 'other',
      }),
    };
  }

  /**
   * Normalise a date string from Claude to YYYY-MM-DD.
   * Handles ISO strings, partial dates, and null.
   * @param {string|null} dateStr
   * @returns {string|null}
   */
  function _normaliseDate(dateStr) {
    if (!dateStr || dateStr === 'null') return null;

    const str = String(dateStr).trim();

    // Already YYYY-MM-DD
    if (/^\d{4}-\d{2}-\d{2}$/.test(str)) return str;

    // ISO datetime → strip time
    if (/^\d{4}-\d{2}-\d{2}T/.test(str)) return str.slice(0, 10);

    // Try native Date parsing
    try {
      const d = new Date(str);
      if (!isNaN(d.getTime())) return UniOrg.dates.iso(d);
    } catch (_) {}

    return null;
  }

  /**
   * Normalise a time string to HH:MM (24-hour).
   * @param {string|null} timeStr
   * @returns {string|null}
   */
  function _normaliseTime(timeStr) {
    if (!timeStr || timeStr === 'null') return null;

    const str = String(timeStr).trim();

    // Already HH:MM or HH:MM:SS
    if (/^\d{2}:\d{2}/.test(str)) return str.slice(0, 5);

    // 12-hour format: "9:00 AM", "2:30 PM"
    const ampm = str.match(/^(\d{1,2}):?(\d{2})?\s*(AM|PM)$/i);
    if (ampm) {
      let h   = parseInt(ampm[1], 10);
      const m = ampm[2] ? parseInt(ampm[2], 10) : 0;
      const p = ampm[3].toUpperCase();
      if (p === 'PM' && h < 12) h += 12;
      if (p === 'AM' && h === 12) h = 0;
      return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
    }

    return null;
  }

  /**
   * Build a tags array from the task object.
   * Includes type, involvement, and confidence-level tags.
   */
  function _buildTags(raw) {
    const tags = [];
    if (raw.type)        tags.push(raw.type);
    if (raw.involvement && raw.involvement !== 'directly_conducts') tags.push(raw.involvement);
    if (raw.confidence === 'low') tags.push('needs-review');
    if (raw.confidence === 'medium') tags.push('verify');
    return tags;
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  CONFIDENCE ROUTING
  // ══════════════════════════════════════════════════════════════════════════

  /**
   * Separate tasks by confidence level.
   * High/Medium → immediate save.
   * Low → flagged for Review Queue.
   *
   * @param {Object[]} tasks
   * @returns {{ confirmed: Object[], review: Object[] }}
   */
  function _routeByConfidence(tasks) {
    const confirmed = [];
    const review    = [];

    for (const t of tasks) {
      if (t.confidence !== null && t.confidence <= 0.4) {
        // Low confidence → Review Queue
        review.push(Object.assign({}, t, { status: 'pending', tags: [...(Array.isArray(t.tags) ? t.tags : []), 'review-queue'] }));
      } else {
        confirmed.push(t);
      }
    }

    return { confirmed, review };
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  AMENDMENT DETECTION
  // ══════════════════════════════════════════════════════════════════════════

  /**
   * Check if the current document appears to amend a previously uploaded one.
   * Compares filenames (minus date/version suffixes) against the existing
   * documents table.
   *
   * This is a lightweight check — full diff happens in a later session.
   *
   * @param {string} filename
   * @param {string} docId     — current document id
   * @returns {Promise<{ isAmendment: boolean, previousDocId: string|null }>}
   */
  async function _checkAmendment(filename, docId) {
    if (!UniOrg.api) return { isAmendment: false, previousDocId: null };

    try {
      const base = filename
        .toLowerCase()
        .replace(/\.(pdf|docx?|xlsx?|csv|jpe?g|png)$/i, '')
        .replace(/[-_\s]\d{4}[-_]\d{2}[-_]\d{2}$/, '')   // strip trailing date
        .replace(/[-_\s]v?\d+(\.\d+)?$/, '')               // strip version suffix
        .trim();

      if (!base || base.length < 4) return { isAmendment: false, previousDocId: null };

      const docs     = await UniOrg.api.documents.getAll();
      const previous = docs.find(d =>
        d.id !== docId &&
        d.filename &&
        d.filename.toLowerCase().startsWith(base) &&
        d.status === 'done'
      );

      return {
        isAmendment:   !!previous,
        previousDocId: previous ? previous.id : null,
      };
    } catch (_) {
      return { isAmendment: false, previousDocId: null };
    }
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  MAIN EXTRACT FUNCTION
  // ══════════════════════════════════════════════════════════════════════════

  /**
   * The full document intelligence pipeline.
   * Called by the dashboard upload handler or drag-drop zone.
   *
   * @param {File}   file
   * @param {Object} [opts]
   * @param {string} [opts.visibility]   — override visibility (skips prompt)
   * @param {Function} [opts.onProgress] — (pct: number, msg: string) => void
   *
   * @returns {Promise<{
   *   ok:        boolean,
   *   tasks:     Object[],    — saved task objects (confirmed confidence only)
   *   review:    Object[],    — low-confidence tasks in review queue
   *   document:  Object,      — the saved document record
   *   docId:     string,
   *   error?:    string,
   * }>}
   */
  async function extract(file, opts = {}) {
    const progress = typeof opts.onProgress === 'function' ? opts.onProgress : () => {};
    let   docRecord = null;

    try {
      // ── Step 1: Validate file ────────────────────────────────────────────
      if (!file) {
        return _fail(null, 'No file provided.', false);
      }

      const maxBytes = MAX_MB * 1024 * 1024;
      if (file.size > maxBytes) {
        const mb = Math.round(file.size / (1024 * 1024) * 10) / 10;
        return _fail(null, `The file is ${mb} MB. UniOrg accepts files up to ${MAX_MB} MB. Try splitting it into smaller sections.`, false);
      }

      const fileType = _detectType(file);
      if (!fileType) {
        return _fail(null,
          `"${file.name}" is not a supported file type. ` +
          'UniOrg accepts: PDF, JPG, PNG, XLSX, XLS, CSV, DOCX, or the text of a message.',
          false
        );
      }

      progress(5, 'Checking for duplicates…');

      // ── Step 2 + 3: Hash + duplicate check ──────────────────────────────
      const hash  = await hashFile(file);
      const dupDoc = await _checkDuplicate(hash);

      if (dupDoc && dupDoc.duplicate) {
        const firstSeen = dupDoc.duplicate.created_at || '';
        const n = dupDoc.duplicate.task_count;
        const msg = 'This document was already read' +
          (typeof n === 'number' ? ` and its ${n} task${n === 1 ? '' : 's'} are in your list.` : '.');
        // One message only: the duplicate event, not an error as well.
        UniOrg.events.emit('extraction:duplicate', { filename: file.name, firstSeen, docId: dupDoc.duplicate.id, message: msg });
        return { ok: false, duplicate: true, tasks: [], review: [], document: dupDoc.duplicate, docId: dupDoc.duplicate.id, error: msg };
      }

      // ── Create (or reuse) the document record ────────────────────────────
      const docFileType = fileType === 'text' ? 'other' : fileType;
      if (UniOrg.api && dupDoc && dupDoc.retry) {
        docRecord = (await UniOrg.api.documents.update(dupDoc.retry.id, {
          filename: file.name, status: 'extracting', error: null,
        })) || Object.assign({}, dupDoc.retry, { status: 'extracting', error: null });
      } else if (UniOrg.api) {
        docRecord = await UniOrg.api.documents.create({
          filename:  file.name,
          // The documents table allows pdf, image, excel, word or other.
          file_type: docFileType,
          file_size: file.size,
          file_hash: hash,
          status:    'extracting',
        });
      } else {
        // Fallback stub when api.js not yet fully loaded
        docRecord = {
          id:        (UniOrg.sync ? UniOrg.sync.uuid() : _localUUID()),
          filename:  file.name,
          file_type: docFileType,
          status:    'extracting',
        };
      }
      await _keepFile(docRecord.id, file);

      const docId = docRecord.id;
      _emit('progress', { pct: 8, message: 'Analysing document…', docId });

      // ── Step 4: Text extraction / image rendering ────────────────────────
      let   messages     = [];
      let   extractionMode = 'text';
      let   pageCount    = null;

      if (fileType === 'excel') {
        // ── Excel / CSV ────────────────────────────────────────────────────
        progress(10, 'Parsing spreadsheet…');

        if (!UniOrg.excel) {
          return _failDoc(docId, docRecord,
            'Spreadsheet reader not ready. Please refresh the page and try again.',
            true
          );
        }

        const excelResult = await UniOrg.excel.parse(file, {
          onProgress: (pct, msg) => {
            progress(10 + Math.round(pct * 0.4), msg);
            _emit('progress', { pct: 10 + Math.round(pct * 0.4), message: msg, docId });
          },
        });

        if (!excelResult.ok) {
          return _failDoc(docId, docRecord, excelResult.error, true);
        }

        extractionMode = 'excel';
        messages = [
          { role: 'user', content: excelResult.text },
        ];

        progress(52, 'Sending to Claude…');
        _emit('progress', { pct: 52, message: 'Sending spreadsheet to Claude…', docId });

      } else if (fileType === 'image') {
        // ── Direct image (JPG / PNG) ───────────────────────────────────────
        progress(15, 'Reading image…');
        _emit('progress', { pct: 15, message: 'Reading image…', docId });

        const { base64, mediaType } = await _imageToBase64(file);
        extractionMode = 'vision';

        messages = [
          {
            role:    'user',
            content: [
              {
                type:   'image',
                source: { type: 'base64', media_type: mediaType, data: base64 },
              },
              {
                type: 'text',
                text: 'Extract all tasks, duties, and deadlines from this document image according to the system instructions.',
              },
            ],
          },
        ];

        progress(50, 'Sending image to Claude…');
        _emit('progress', { pct: 50, message: 'Sending image to Claude…', docId });

      } else if (fileType === 'text') {
        // ── Plain text: a forwarded or pasted message ─────────────────────
        progress(15, 'Reading message…');

        let text = '';
        try { text = (await file.text()).trim(); } catch (_) { text = ''; }
        if (!text) {
          return _failDoc(docId, docRecord, 'There was no text in that message.', false);
        }
        extractionMode = 'text';

        messages = [
          {
            role:    'user',
            content: 'The following is the text of a message, such as a circular or notice ' +
                     'forwarded on WhatsApp or by email:\n\n' + text,
          },
        ];

        progress(50, 'Sending to Claude…');
        _emit('progress', { pct: 50, message: 'Sending message to Claude…', docId });

      } else if (fileType === 'word') {
        // ── Word document ──────────────────────────────────────────────────
        progress(15, 'Reading Word document…');

        const text = await _extractDocxText(file);
        extractionMode = 'text';

        messages = [
          { role: 'user', content: text },
        ];

        progress(50, 'Sending to Claude…');
        _emit('progress', { pct: 50, message: 'Sending Word document to Claude…', docId });

      } else {
        // ── PDF (text or vision) ───────────────────────────────────────────
        progress(10, 'Loading PDF reader…');
        _emit('progress', { pct: 10, message: 'Loading PDF reader…', docId });

        try {
          await _loadPDFJS();
        } catch (pdfLoadErr) {
          return _failDoc(docId, docRecord, pdfLoadErr.message, true);
        }

        let buffer;
        try {
          buffer = await file.arrayBuffer();
        } catch (_) {
          return _failDoc(docId, docRecord, 'Could not read the PDF file. Make sure it is not open in another program.', false);
        }

        progress(18, 'Extracting text from PDF…');
        _emit('progress', { pct: 18, message: 'Extracting text…', docId });

        // Try text extraction first
        let pdfText   = '';
        let pdfPages  = 1;
        try {
          const textResult = await _extractPDFText(buffer, (pct, msg) => {
            progress(18 + Math.round(pct * 0.25), msg);
            _emit('progress', { pct: 18 + Math.round(pct * 0.25), message: msg, docId });
          });
          pdfText  = textResult.text;
          pdfPages = textResult.pageCount;
          pageCount = pdfPages;
        } catch (textErr) {
          console.warn('[UniOrg.extractor] PDF text extraction failed:', textErr);
          pdfText = '';
        }

        const isScanned = !pdfText || pdfText.replace(/\s/g, '').length < MIN_TEXT;

        if (isScanned) {
          // Switch to vision mode
          extractionMode = 'vision';
          progress(30, 'Scanned PDF detected — switching to vision mode…');
          _emit('progress', { pct: 30, message: 'Scanned document detected — rendering pages…', docId });

          let images;
          try {
            const renderResult = await _renderPDFToImages(buffer, (pct, msg) => {
              progress(30 + Math.round(pct * 0.2), msg);
              _emit('progress', { pct: 30 + Math.round(pct * 0.2), message: msg, docId });
            });
            images    = renderResult.images;
            pageCount = renderResult.pageCount;
          } catch (renderErr) {
            return _failDoc(docId, docRecord,
              'Could not render the scanned PDF. The file may be corrupted or protected. ' +
              'Try exporting it as a PNG image and re-uploading.',
              true
            );
          }

          // Build vision messages — one image block per page
          const contentBlocks = images.map(img => ({
            type:   'image',
            source: { type: 'base64', media_type: 'image/jpeg', data: img },
          }));

          contentBlocks.push({
            type: 'text',
            text: 'Extract all tasks, duties, and deadlines from these document pages according to the system instructions.',
          });

          messages = [{ role: 'user', content: contentBlocks }];

        } else {
          // Text-based PDF
          extractionMode = 'text';
          messages = [{ role: 'user', content: pdfText }];
        }

        progress(52, 'Sending to Claude…');
        _emit('progress', { pct: 52, message: 'Sending to Claude for analysis…', docId });
      }

      // Update document record with extraction mode
      if (UniOrg.api && docRecord) {
        await UniOrg.api.documents.update(docRecord.id, {
          extraction_mode: extractionMode,
          page_count:      pageCount,
        });
      }

      // ── Step 5 + 6: Build prompt and call Claude ─────────────────────────
      const systemPrompt = _buildSystemPrompt();

      let rawResponse;
      try {
        rawResponse = await _callClaude(messages, systemPrompt);
      } catch (apiErr) {
        return _failDoc(docId, docRecord, apiErr.message, true, apiErr.code);
      }

      progress(80, 'Parsing extracted tasks…');
      _emit('progress', { pct: 80, message: 'Parsing extracted tasks…', docId });

      // ── Step 7: Parse response ────────────────────────────────────────────
      const rawTasks = _parseResponse(rawResponse);

      if (rawTasks.length === 0) {
        // No tasks found — not an error, just an empty result
        if (UniOrg.api && docRecord) {
          await UniOrg.api.documents.update(docRecord.id, {
            status:     'done',
            task_count: 0,
          });
        }

        await _dropFile(docId);
        _emit('done', { tasks: [], review: [], document: docRecord, docId });

        return { ok: true, tasks: [], review: [], document: docRecord, docId };
      }

      // ── Step 8: Confidence routing ────────────────────────────────────────
      const { confirmed, review } = _routeByConfidence(rawTasks);

      progress(85, `Saving ${confirmed.length} task(s)…`);
      _emit('progress', { pct: 85, message: `Saving ${rawTasks.length} extracted task(s)…`, docId });

      // ── Step 9: Amendment check ───────────────────────────────────────────
      const amendment = await _checkAmendment(file.name, docId);
      if (amendment.isAmendment) {
        UniOrg.events.emit('extraction:amendment', {
          docId,
          previousDocId: amendment.previousDocId,
          changes:       [],  // full diff in a later session
        });
      }

      // ── Step 11: Save tasks via UniOrg.api ───────────────────────────────
      let savedTasks  = [];
      let savedReview = [];

      if (UniOrg.api) {
        // Stamp document_id on all tasks
        const toSave = confirmed.map(t => Object.assign({}, t, { document_id: docId }));
        const revSave = review.map(t => Object.assign({}, t, { document_id: docId }));

        savedTasks  = await UniOrg.api.tasks.bulkCreate(toSave);
        savedReview = await UniOrg.api.tasks.bulkCreate(revSave);

        // Update document record
        await UniOrg.api.documents.update(docRecord.id, {
          status:     'done',
          task_count: savedTasks.length + savedReview.length,
        });

        // Log to changelog
        if (UniOrg.api.changelog) {
          await UniOrg.api.changelog.logExtraction(
            docRecord,
            savedTasks.length + savedReview.length
          );
        }
      } else {
        savedTasks  = confirmed;
        savedReview = review;
      }

      await _dropFile(docId);

      progress(100, 'Done!');
      _emit('progress', { pct: 100, message: 'Extraction complete.', docId });

      _emit('done', {
        tasks:    savedTasks,
        review:   savedReview,
        document: docRecord,
        docId,
      });

      return {
        ok:       true,
        tasks:    savedTasks,
        review:   savedReview,
        document: docRecord,
        docId,
      };

    } catch (unexpectedErr) {
      console.error('[UniOrg.extractor] Unexpected pipeline error:', unexpectedErr);

      const msg = unexpectedErr.message || 'An unexpected error occurred during extraction.';
      if (docRecord) return _failDoc(docRecord.id, docRecord, msg, true);
      return _fail(null, msg, true);
    }
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  HELPERS
  // ══════════════════════════════════════════════════════════════════════════

  function _emit(event, data) {
    UniOrg.events.emit(`extraction:${event}`, data);
  }

  function _fail(docId, msg, recoverable) {
    _emit('error', { error: msg, docId, recoverable });
    return { ok: false, tasks: [], review: [], document: null, docId, error: msg };
  }

  async function _failDoc(docId, docRecord, msg, recoverable, code) {
    if (UniOrg.api && docRecord) {
      try {
        await UniOrg.api.documents.update(docRecord.id, {
          status: 'failed',
          error:  msg,
        });
      } catch (_) {}
    }
    _emit('error', { error: msg, docId, recoverable, code: code || null });
    return { ok: false, tasks: [], review: [], document: docRecord, docId, error: msg, code: code || null };
  }

  /** Fallback UUID when UniOrg.sync isn't loaded. */
  function _localUUID() {
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => {
      const r = (Math.random() * 16) | 0;
      return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
    });
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  PUBLIC INTERFACE
  // ══════════════════════════════════════════════════════════════════════════

  const extractor = {
    extract,
    retry,
    canRetry,
    hashFile,
    isSupported,

    /**
     * Returns true if the document pipeline is ready to run.
     * (Profile must be complete + API key present OR team_shared mode.)
     */
    isReady() {
      // The key lives on the server, so every signed-in person can use AI.
      return true;
    },
  };

  UniOrg.extractor = extractor;
  UniOrg.ai = { ask: ask };

  UniOrg.events.emit('extractor:ready', {});

  console.info('%c◈ UniOrg — extractor.js ready', 'color:#c9a84c;font-weight:bold');

})();
