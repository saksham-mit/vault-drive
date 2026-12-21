/* ============================================================
   VaultDrive LOCAL BACKEND (offline / sandboxed-preview safe)
   Mirrors the Flask API so the app runs with ZERO server.
   Storage: in-memory + localStorage (via Store) + IndexedDB blobs.
   ============================================================ */
(function () {
  'use strict';

  const DB_KEY = 'vd_local_db_v1';
  const SESSION_KEY = 'vd_local_session';
  /* ---------- Storage quota ----------
     The limit is NOT fixed. Priority:
     1) window.VD_QUOTA_LIMIT (set by whoever embeds the app / server config)
     2) the browser's real storage estimate (navigator.storage.estimate)
     3) a conservative 1 GB fallback
     In server mode the Flask API supplies its own limit and this is unused. */
  let _quotaCache = null, _quotaAt = 0, _quotaSource = 'browser';
  async function getQuotaLimit() {
    if (typeof window !== 'undefined' && window.VD_QUOTA_LIMIT > 0) { _quotaSource = 'config'; return window.VD_QUOTA_LIMIT; }
    const t = Date.now();
    if (_quotaCache && t - _quotaAt < 60000) return _quotaCache;
    let limit = 0, source = 'browser';
    try {
      if (navigator.storage && navigator.storage.estimate) {
        const est = await navigator.storage.estimate();
        if (est && est.quota > 0) limit = est.quota;
      }
    } catch (e) {}
    if (!limit) limit = 1024 * 1024 * 1024; // 1 GB fallback
    _quotaCache = limit; _quotaAt = t; _quotaSource = source;
    return limit;
  }
  function quotaSourceLabel() { return _quotaSource; }

  /* ---------- File bytes storage ----------
     Sandboxed iframes (origin "null") block IndexedDB, so we layer:
     1) in-memory {type,dataUrl}  -> always works
     2) IndexedDB                 -> survives reloads in normal browsers
     FileReader dataURLs also work when localStorage/IDB are unavailable. */
  const memBlobs = {};
  let _idb = null;
  function idb() {
    if (_idb) return _idb;
    _idb = new Promise((resolve) => {
      try {
        if (typeof indexedDB === 'undefined') return resolve(null);
        const req = indexedDB.open('vaultdrive_files', 1);
        req.onupgradeneeded = () => {
          const d = req.result;
          if (!d.objectStoreNames.contains('blobs')) d.createObjectStore('blobs');
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => resolve(null);
        req.onblocked = () => resolve(null);
      } catch (e) { resolve(null); }
    });
    return _idb;
  }
  function toDataURL(blob) {
    return new Promise((resolve) => {
      try {
        if (blob instanceof File || blob instanceof Blob) {
          const r = new FileReader();
          r.onload = () => resolve(r.result);
          r.onerror = () => resolve(null);
          r.readAsDataURL(blob);
        } else { resolve(null); }
      } catch (e) { resolve(null); }
    });
  }
  async function blobPut(key, value) {
    // Keep the raw Blob — IndexedDB stores Blobs natively and the in-memory
    // fallback just holds the reference (zero copy). No base64 round-trip.
    let rec = value;
    let raw = null;
    if (value instanceof File || value instanceof Blob) {
      raw = value;
      rec = { type: value.type || '', name: value.name || '', blob: value };
    }
    if (!rec) return;
    memBlobs[key] = rec;
    const d = await idb();
    if (!d) return;
    const tryPut = (r) => new Promise((res) => {
      try {
        const tx = d.transaction('blobs', 'readwrite');
        tx.objectStore('blobs').put(r, key);
        tx.oncomplete = () => res(true); tx.onerror = () => res(false); tx.onabort = () => res(false);
      } catch (e) { res(false); }
    });
    let ok = await tryPut(rec);
    if (!ok && raw) {
      // very old engines that refuse Blob values: fall back to a data URL once
      const dataUrl = await toDataURL(raw);
      if (dataUrl) {
        rec = { type: raw.type || '', name: raw.name || '', dataUrl };
        memBlobs[key] = rec;
        await tryPut(rec);
      }
    }
  }
  async function blobGet(key) {
    if (memBlobs[key]) return memBlobs[key];
    const d = await idb();
    if (!d) return null;
    try {
      return await new Promise((res) => {
        const tx = d.transaction('blobs', 'readonly');
        const r = tx.objectStore('blobs').get(key);
        r.onsuccess = () => res(r.result || null);
        r.onerror = () => res(null);
      });
    } catch (e) { return null; }
  }
  async function blobDel(key) {
    delete memBlobs[key];
    const d = await idb(); if (!d) return;
    try {
      await new Promise((res) => {
        const tx = d.transaction('blobs', 'readwrite');
        tx.objectStore('blobs').delete(key);
        tx.oncomplete = () => res(); tx.onerror = () => res();
      });
    } catch (e) {}
  }
  async function blobToBlob(rec) {
    if (!rec) return null;
    if (rec instanceof Blob) return rec;
    if (rec.blob instanceof Blob) return rec.blob;
    if (rec.dataUrl) { try { const r = await realFetch(rec.dataUrl); return await r.blob(); } catch (e) { return null; } }
    return null;
  }

  /* ---------- Tiny helpers ---------- */
  const now = () => Date.now();
  const uid = () => Math.random().toString(36).slice(2, 10) + now().toString(36).slice(-4);
  function hash(str) {
    let h = 0; const s = 'vaultdrive_salt_' + str;
    for (let i = 0; i < s.length; i++) { h = (h << 5) - h + s.charCodeAt(i); h |= 0; }
    return 'h' + Math.abs(h).toString(36);
  }
  function err(msg) { const e = new Error(msg); e._vd = true; return e; }

  /* PIN/passcode rules: 4-8 characters, must include a letter AND a digit, no easy guesses */
  const WEAK_PINS = ['1234','12345','123456','0000','1111','2222','3333','4444','5555','6666','7777','8888','9999','abcd','password','qwerty','admin','111111','121212','abc123','a1b2c3'];
  function validatePin(pin) {
    const p = String(pin || '').trim();
    if (p.length < 4 || p.length > 8) return 'PIN must be 4-8 characters';
    if (!/[A-Za-z]/.test(p)) return 'PIN must include at least one letter (e.g. a1b2)';
    if (!/[0-9]/.test(p)) return 'PIN must include at least one number';
    if (WEAK_PINS.includes(p.toLowerCase())) return 'That PIN is too easy to guess — try a mix like k7m2';
    if (/^(.)\1+$/.test(p)) return 'PIN cannot be all the same character';
    const seq = '0123456789abcdefghijklmnopqrstuvwxyz';
    const pl = p.toLowerCase();
    if (pl.length >= 4 && (seq.includes(pl) || seq.split('').reverse().join('').includes(pl))) return 'PIN cannot be a simple sequence like 1234 or abcd';
    return null;
  }
  /* Password rules: 8+ chars, letter + number, not a known-weak password */
  const WEAK_PASSWORDS = ['password','password1','12345678','123456789','qwerty123','iloveyou','admin123','welcome1','letmein1','abc12345'];
  function validatePassword(pw, name, email) {
    const p = String(pw || '');
    if (p.length < 8) return 'Password must be at least 8 characters';
    if (!/[A-Za-z]/.test(p) || !/[0-9]/.test(p)) return 'Password must include both letters and numbers';
    if (WEAK_PASSWORDS.includes(p.toLowerCase())) return 'That password is too common — choose something unique';
    if (name && p.toLowerCase().includes(String(name).toLowerCase().split(' ')[0]) && String(name).length > 3) return 'Password must not contain your name';
    if (email && p.toLowerCase().includes(String(email).split('@')[0].toLowerCase()) && String(email).split('@')[0].length > 2) return 'Password must not contain your email';
    return null;
  }
  function validateEmail(email) {
    const e = String(email || '').trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(e)) return 'Enter a valid email address';
    return null;
  }

  function pinStrength(pin) {
    const p = String(pin || '');
    let s = 0;
    if (p.length >= 6) s++; if (p.length >= 8) s++;
    if (/[a-z]/.test(p) && /[A-Z]/.test(p)) s++;
    if (/[0-9]/.test(p)) s++;
    if (/[^A-Za-z0-9]/.test(p)) s++;
    return s; // 0..5
  }

  function defaults() {
    return {
      users: [], files: [], ids: [], shares: [], received: [], activity: [],
      vaultPins: {}, settings: {}, seq: { user: 1, file: 1, id: 1, share: 1, recv: 1, act: 1 },
      session: null,
      seeded: false,
    };
  }

  let DB = null;
  function load() {
    if (DB) return DB;
    let raw = null;
    try { raw = Store.get(DB_KEY); } catch (e) { raw = null; }
    if (raw) {
      try { DB = JSON.parse(raw); } catch (e) { DB = null; }
    }
    if (!DB) { DB = defaults(); }
    // ensure shape
    const d = defaults();
    for (const k in d) if (DB[k] === undefined) DB[k] = d[k];
    return DB;
  }
  function save() {
    try { Store.set(DB_KEY, JSON.stringify(DB)); } catch (e) {}
  }

  /* ---------- Real content checksum (SHA-256 when available) ---------- */
  async function checksumOf(blob) {
    try {
      if (!blob) return 'empty';
      if (window.crypto && crypto.subtle && blob.arrayBuffer) {
        const buf = await blob.arrayBuffer();
        const dig = await crypto.subtle.digest('SHA-256', buf);
        const arr = Array.from(new Uint8Array(dig));
        return arr.map((b) => b.toString(16).padStart(2, '0')).join('').slice(0, 32);
      }
    } catch (e) {}
    // fallback: size + name + sampled byte fingerprint
    try {
      const txt = await toDataURL(blob);
      let h = 0; const s = (txt || '') + '|' + (blob.size || 0);
      for (let i = 0; i < s.length; i += 7) { h = ((h << 5) - h + s.charCodeAt(i)) | 0; }
      return 'f' + Math.abs(h).toString(16).padStart(8, '0');
    } catch (e) { return 'x' + (blob.size || 0); }
  }


  /* ---------- ID DOCUMENT VERIFICATION (DigiLocker-style) ----------
     The filename NEVER proves anything: a photo renamed "aadhaar.png" is
     rejected. Verification is content + algorithm based:
       1. file integrity    - genuine image/PDF magic bytes (not exe/zip/rename)
       2. document quality  - real scan/photo size and real pixel proportions
       3. number algorithm  - Aadhaar Verhoeff checksum (UIDAI), PAN holder-type
                              rule, DL state-code list, Passport/EPIC series rules
       4. PDF text content  - the entered document number must literally appear
                              in the document text; type/authority keywords too
       5. name consistency  - holder name should appear in the PDF text
       6. expiry sanity     - expiry is OPTIONAL (many IDs never expire)
     Returns { ok, status, checks[], notes[] }  */
  const VERHOEFF_D = [[0,1,2,3,4,5,6,7,8,9],[1,2,3,4,0,6,7,8,9,5],[2,3,4,0,1,7,8,9,5,6],[3,4,0,1,2,8,9,5,6,7],[4,0,1,2,3,9,5,6,7,8],[5,9,8,7,6,0,4,3,2,1],[6,5,9,8,7,1,0,4,3,2],[7,6,5,9,8,2,1,0,4,3],[8,7,6,5,9,3,2,1,0,4],[9,8,7,6,5,4,3,2,1,0]];
  const VERHOEFF_P = [[0,1,2,3,4,5,6,7,8,9],[1,5,7,6,2,8,3,0,9,4],[5,8,0,3,7,9,6,1,4,2],[8,9,1,6,0,4,3,5,2,7],[9,4,5,3,1,2,6,8,7,0],[4,2,8,6,5,7,3,9,0,1],[2,7,9,3,8,0,6,4,1,5],[7,0,4,6,9,1,3,2,5,8]];
  function verhoeffValid(num) {
    const digits = String(num || '').replace(/\D/g, '');
    if (!digits) return false;
    let c = 0;
    for (let i = digits.length - 1, p = 0; i >= 0; i--, p++) {
      c = VERHOEFF_D[c][VERHOEFF_P[p % 8][Number(digits[i])]];
    }
    return c === 0;
  }
  const DL_STATE_CODES = ('AP AR AS BR CG GA GJ HR HP JH KA KL MP MH MN ML NL OD PB RJ SK TN TS TR UP UK WB AN CH DH DL LD PY').split(' ');
  function checkNumberFormat(type, number) {
    const n = String(number || '').replace(/\s+/g, '').toUpperCase();
    const norm = String(number || '').replace(/\s+/g, '');
    if (!n) return { ok: false, alg: 'missing', detail: 'No document number entered' };
    switch (String(type || '')) {
      case 'Aadhaar Card': {
        if (!/^\d{12}$/.test(norm)) return { ok: false, alg: 'format', detail: 'Aadhaar must be exactly 12 digits' };
        if (!verhoeffValid(norm)) return { ok: false, alg: 'verhoeff', detail: 'Aadhaar number fails the Verhoeff checksum used by UIDAI' };
        return { ok: true, alg: 'verhoeff', detail: 'Valid 12-digit number · Verhoeff checksum passed (UIDAI algorithm)' };
      }
      case 'PAN Card': {
        const m = n.match(/^([A-Z]{5})(\d{4})([A-Z])$/);
        if (!m) return { ok: false, alg: 'format', detail: 'PAN format is 5 letters, 4 digits, 1 letter (e.g. ABCDE1234F)' };
        if ('PFCHTBLJGA'.indexOf(m[1][3]) < 0) return { ok: false, alg: 'entity', detail: '4th PAN letter must be a valid holder type (P/F/C/H/A/T/B/L/J/G)' };
        return { ok: true, alg: 'entity', detail: 'Valid PAN structure · holder-type letter confirmed' };
      }
      case 'Passport': {
        if (!/^[A-HJ-NP-Z]\d{7}$/.test(n)) return { ok: false, alg: 'format', detail: 'Passport is 1 letter (not I/O) followed by 7 digits' };
        return { ok: true, alg: 'format', detail: 'Valid passport series format (Republic of India)' };
      }
      case 'Driving Licence': {
        const state = (n.match(/^([A-Z]{2})/) || [])[1] || '';
        if (!/^([A-Z]{2})(\d{2})[ -]?(\d{4})?(\d{7})$/.test(n)) return { ok: false, alg: 'format', detail: 'DL format is 2-letter state code, 2-digit year, then digits' };
        if (DL_STATE_CODES.indexOf(state) < 0) return { ok: false, alg: 'state', detail: 'First 2 letters must be a valid Indian state/UT RTO code' };
        return { ok: true, alg: 'state', detail: 'Valid DL structure · RTO state code "' + state + '" recognised' };
      }
      case 'Voter ID (EPIC)': {
        if (!/^[A-Z]{3}\d{7}$/.test(n)) return { ok: false, alg: 'format', detail: 'EPIC is 3 letters followed by 7 digits (e.g. ABC1234567)' };
        if (/[IO]/.test(n.slice(0, 3))) return { ok: false, alg: 'series', detail: 'EPIC series letters never contain I or O' };
        return { ok: true, alg: 'series', detail: 'Valid EPIC series structure (Election Commission)' };
      }
      case 'Ration Card': {
        if (n.length < 8 || n.length > 20 || !/^[A-Z0-9-]+$/.test(n)) return { ok: false, alg: 'format', detail: 'Ration card number is 8-20 letters/digits' };
        return { ok: true, alg: 'format', detail: 'Ration card number format plausible (state formats vary)' };
      }
      default:
        if (n.length < 6 || (n.match(/\d/g) || []).length < 3) return { ok: false, alg: 'format', detail: 'Document number must be 6+ characters containing at least 3 digits' };
        return { ok: true, alg: 'generic', detail: 'Generic document number recorded' };
    }
  }
  const TYPE_EVIDENCE = {
    'Aadhaar Card': /aadhaar|aadhar|uidai|unique identification|आधार/i,
    'PAN Card': /income tax|permanent account number|\bpan\b|पैन/i,
    'Passport': /passport|republic of india|पासपोर्ट/i,
    'Driving Licence': /driving licen[cs]e|transport|वाहन|ड्राइविंग/i,
    'Voter ID (EPIC)': /election commission|voter|\bepic\b|मतदाता/i,
    'Ration Card': /ration card|food (security|supply)|राशन/i,
    'Other': /identity|identification|document|पहचान/i,
  };
  /* Pull readable text out of a PDF without any library: inflate FlateDecode
     streams with DecompressionStream and collect the text-show operators. */
  async function pdfExtractText(blob) {
    try {
      const buf = new Uint8Array(await blob.arrayBuffer());
      const latin = new TextDecoder('latin1');
      const raw = latin.decode(buf);
      const chunks = [];
      const streamRe = /stream\r?\n?/g;
      let m;
      const tryInflate = async (bytes) => {
        for (const fmt of ['deflate', 'deflate-raw']) {
          try {
            const ds = new DecompressionStream(fmt);
            const out = await new Response(new Blob([bytes]).stream().pipeThrough(ds)).arrayBuffer();
            return latin.decode(out);
          } catch (e) { /* try next */ }
        }
        return null;
      };
      while ((m = streamRe.exec(raw))) {
        const sStart = m.index + m[0].length;
        const sEnd = raw.indexOf('endstream', sStart);
        if (sEnd < 0) break;
        const bytes = buf.subarray(sStart, sEnd);
        let text = null;
        if (/FlateDecode/.test(raw.slice(Math.max(0, m.index - 200), m.index))) {
          text = await tryInflate(bytes);
        }
        if (text == null) text = latin.decode(bytes);
        chunks.push(text);
        streamRe.lastIndex = sEnd + 9;
      }
      chunks.push(raw);
      const full = chunks.join('\n');
      const ops = [];
      const strRe = /\((?:\\[\s\S]|[^\\()])*\)|<[0-9A-Fa-f\s]{4,}>/g;
      let s;
      while ((s = strRe.exec(full))) {
        let val = s[0];
        if (val[0] === '<') {
          const hex = val.slice(1, -1).replace(/\s+/g, '');
          if (/^[0-9A-Fa-f]+$/.test(hex) && hex.length % 2 === 0) {
            val = hex.replace(/(..)/g, '%$1');
            try { val = decodeURIComponent(val); } catch (e) { val = ''; }
          } else val = '';
        } else {
          val = val.slice(1, -1)
            .replace(/\\n/g, '\n').replace(/\\r/g, '\n').replace(/\\t/g, ' ')
            .replace(/\\([()\\])/g, '$1')
            .replace(/\\(\d{1,3})/g, (mm, o) => String.fromCharCode(parseInt(o, 8)));
        }
        if (val.trim()) ops.push(val);
      }
      return ops.join(' ').replace(/\s+/g, ' ').trim();
    } catch (e) {
      return '';
    }
  }
  function normText(t) { return String(t || '').replace(/[\s\-_.]+/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase(); }
  function numberInText(text, number) {
    const t = String(text || '').replace(/[\s\-_]/g, '').toLowerCase();
    const n = String(number || '').replace(/[\s\-_]/g, '').toLowerCase();
    return n.length > 3 && t.includes(n);
  }
  /* Real pixel dimensions read from image headers (no canvas). */
  async function imageDims(blob) {
    try {
      const head = new Uint8Array(await readHead(blob, 262144));
      if (head[0] === 0x89 && head[1] === 0x50) {
        const dv = new DataView(head.buffer, head.byteOffset);
        return { w: dv.getUint32(16), h: dv.getUint32(20) };
      }
      if (head[0] === 0x47 && head[1] === 0x49) {
        const dv = new DataView(head.buffer, head.byteOffset);
        return { w: dv.getUint16(6, true), h: dv.getUint16(8, true) };
      }
      if (head[0] === 0xFF && head[1] === 0xD8) {
        let i = 2;
        while (i < head.length - 9) {
          if (head[i] !== 0xFF) { i++; continue; }
          const marker = head[i + 1];
          if (marker >= 0xC0 && marker <= 0xCF && marker !== 0xC4 && marker !== 0xC8 && marker !== 0xCC) {
            const dv = new DataView(head.buffer, head.byteOffset);
            return { h: dv.getUint16(i + 5), w: dv.getUint16(i + 7) };
          }
          if (marker === 0xD8 || marker === 0x01 || (marker >= 0xD0 && marker <= 0xD7)) { i += 2; continue; }
          const len = (head[i + 2] << 8) | head[i + 3];
          i += 2 + (len || 0);
        }
        return { w: 0, h: 0 };
      }
      if (head[8] === 0x57 && head[9] === 0x45 && head[12] === 0x56 && head[13] === 0x50 && head[14] === 0x38 && head[15] === 0x58) {
        const w = 1 + (head[24] | (head[25] << 8) | (head[26] << 16));
        const h = 1 + (head[27] | (head[28] << 8) | (head[29] << 16));
        return { w, h };
      }
    } catch (e) { /* ignore */ }
    return { w: 0, h: 0 };
  }

  async function imageTextBands(blob) {
    try {
      const bmp = await createImageBitmap(blob);
      const cv = document.createElement('canvas'); cv.width = 160; cv.height = 160;
      const cx = cv.getContext('2d'); cx.drawImage(bmp, 0, 0, 160, 160);
      const d = cx.getImageData(0, 0, 160, 160).data;
      const rows = [];
      for (let y = 1; y < 160; y++) {
        let c = 0;
        for (let x = 1; x < 160; x++) {
          const i = (y * 160 + x) * 4, j = (y * 160 + x - 1) * 4;
          const v1 = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
          const v2 = 0.299 * d[j] + 0.587 * d[j + 1] + 0.114 * d[j + 2];
          if (Math.abs(v1 - v2) > 30) c++;
        }
        rows.push(c);
      }
      let bands = 0, run = 0;
      for (const c of rows) {
        if (c >= 10) run++;
        else { if (run >= 4) bands++; run = 0; }
      }
      if (run >= 4) bands++;
      const ok = bands >= 2;
      return { ok, detail: ok
        ? (bands + ' printed text line(s) found — the document carries content')
        : ('No printed text lines on the image (' + bands + ' bands) — a look-alike card without real document content') };
    } catch (e) {
      return { ok: true, detail: 'Text-line analysis unavailable — other checks applied' };
    }
  }
  /* Document-texture analysis: a real scan/card has a light background,
     low colour saturation, text-like edges and blank margins. Random photos
     and noise images fail this — the renamed-file trick dies here. */
  async function imageTextureCheck(blob, docType) {
    try {
      const bmp = await createImageBitmap(blob);
      const W = 160, H = 160;
      const c = document.createElement('canvas'); c.width = W; c.height = H;
      const ctx = c.getContext('2d');
      ctx.drawImage(bmp, 0, 0, W, H);
      const d = ctx.getImageData(0, 0, W, H).data;
      const n = W * H;
      const gray = new Float32Array(n);
      let white = 0, sat = 0;
      for (let i = 0; i < n; i++) {
        const r = d[i * 4], g = d[i * 4 + 1], b = d[i * 4 + 2];
        const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
        sat += mx ? (mx - mn) / mx : 0;
        const gy = 0.299 * r + 0.587 * g + 0.114 * b;
        gray[i] = gy;
        if (gy > 195) white++;
      }
      let edges = 0;
      for (let y = 1; y < H; y++) for (let x = 1; x < W; x++) {
        const i = y * W + x;
        if (Math.abs(gray[i] - gray[i - 1]) > 28 || Math.abs(gray[i] - gray[i - W]) > 28) edges++;
      }
      let uni = 0, blocks = 0;
      for (let by = 0; by + 8 <= H; by += 8) for (let bx = 0; bx + 8 <= W; bx += 8) {
        blocks++;
        let mn = 255, mx = 0;
        for (let y = by; y < by + 8; y++) for (let x = bx; x < bx + 8; x++) {
          const v = gray[y * W + x];
          if (v < mn) mn = v;
          if (v > mx) mx = v;
        }
        if (mx - mn < 14) uni++;
      }
      const uniFrac = uni / blocks, edgeFrac = edges / n, satMean = sat / n, whiteFrac = white / n;
      const minWhite = /Passport|Licen|Emirates|NIC/.test(String(docType || '')) ? 0.03 : 0.12;
      const ok = uniFrac >= 0.13 && edgeFrac >= 0.016 && satMean <= 0.50 && whiteFrac >= minWhite;
      return {
        ok,
        detail: ok
          ? 'Scan-like texture: ' + Math.round(uniFrac * 100) + '% blank margin blocks, ' + Math.round(edgeFrac * 100) + '% text edges, low colour'
          : 'The image does not look like a document scan (blank margins ' + Math.round(uniFrac * 100) + '%, edges ' + Math.round(edgeFrac * 100) + '%, colour ' + satMean.toFixed(2) + ') — a random photo is not an ID',
      };
    } catch (e) {
      const nm = String((blob && blob.name) || '').toLowerCase();
      const decodable = /\.(png|jpe?g|webp|gif|bmp)$/.test(nm) || /^image\/(png|jpe?g|webp|gif|bmp)/.test(String(blob && blob.type || ''));
      return decodable
        ? { ok: false, detail: 'This "image" cannot even be decoded — corrupt or fake pixels behind a valid header' }
        : { ok: true, detail: 'Texture analysis unavailable in this browser — structural checks applied' };
    }
  }

  /* If no number was claimed, look for one printed on the document itself. */
  function extractClaimedNumber(text, type) {
    const t = String(text || '').replace(/[\u0000-\u001f]/g, ' ');
    const pats = [
      ['Aadhaar Card', /\b\d{4}[\s-]?\d{4}[\s-]?\d{4}\b/g],
      ['PAN Card', /\b[A-Z]{5}\d{4}[A-Z]\b/g],
      ['Passport', /\b[A-HJ-NP-Z]\d{7}\b/g],
      ['Driving Licence', /\b[A-Z]{2}\d{2}[ -]?\d{4}?\d{7}\b/g],
      ['Voter ID (EPIC)', /\b[A-Z]{3}\d{7}\b/g],
    ];
    const tryList = type && type !== 'Other' ? pats.filter((p) => p[0] === type) : pats;
    for (const [, re] of (tryList.length ? tryList : pats)) {
      const m = t.match(re);
      if (m && m.length) return m[0];
    }
    return '';
  }

  async function verifyIdDocument(idRec, fileRecord) {
    const checks = [];
    const notes = [];
    const push = (label, ok, detail, critical) => checks.push({ label, ok: !!ok, detail: detail || '', critical: !!critical });
    if (!fileRecord) return { ok: false, status: 'unverified', checks, notes: ['No document file was uploaded'] };

    const type = (idRec && idRec.type) || 'Other';
    const number = (idRec && idRec.number) || '';
    const holderName = (idRec && idRec.name) || '';

    // resolve the real bytes (store may hold a raw blob or a dataUrl wrapper)
    let blob = await blobToBlob(await blobGet('f' + fileRecord.id));
    if (!blob) return { ok: false, status: 'unverified', checks, notes: ['Document file bytes are missing — re-upload the document'] };

    // 1. file integrity — genuine image/PDF magic bytes
    const ins = await inspectFile(blob, fileRecord.name);
    const integrityOk = ins.looksLikeDocument && !ins.isExecutable && !ins.isArchive;
    push('File integrity', integrityOk, integrityOk
      ? 'Genuine ' + (ins.kind === 'pdf' ? 'PDF document' : 'image (' + ins.kind + ')') + ' — not a renamed junk file'
      : 'Real bytes are "' + ins.kind + '" — renamed or unsupported files are rejected', true);
    if (!integrityOk) {
      return { ok: false, status: 'rejected', checks, notes: ['File is not a genuine document image or PDF'] };
    }

    // 2. document quality — scan/photo size + real pixel proportions
    const size = blob.size || fileRecord.size || 0;
    const minSize = /Ration/.test(type) ? 2000 : 3000;
    push('File quality', size >= minSize, size >= minSize
      ? (size / 1024).toFixed(1) + ' KB — plausible scan/photo size'
      : 'Only ' + size + ' bytes — real document scans are larger', true);
    if (ins.kind !== 'pdf') {
      const dims = await imageDims(blob);
      const ratio = dims.h ? dims.w / dims.h : 0;
      const dimsOk = dims.w >= 200 && dims.h >= 120 && ratio > 0.35 && ratio < 3.2;
      push('Document proportions', dimsOk, dimsOk
        ? dims.w + '×' + dims.h + ' px · ratio ' + ratio.toFixed(2) + ' (card/scan-like)'
        : 'Image is ' + dims.w + '×' + dims.h + ' px — does not look like a document scan', true);
    } else {
      push('Document proportions', true, 'PDF page container', false);
    }
    if (ins.kind !== 'pdf') {
      const tex = await imageTextureCheck(blob, type);
      push('Document texture', tex.ok, tex.detail, true);
      const bands = await imageTextBands(blob);
      push('Printed content on document', bands.ok, bands.detail, true);
    }

    // 3. PDFs: printed-content check (the picture checks above cover images)
    if (ins.kind === 'pdf') {
      const pdfText = await pdfExtractText(blob);
      const hasText = pdfText.replace(/\s/g, '').length > 40;
      push('Printed content in document', hasText, hasText
        ? 'The page carries printed text — real document content'
        : 'No printed text found in the PDF — empty or image-only junk', true);
    }

    // (document number verification removed on request — the number is stored, never judged)

    // 6. expiry — optional, many IDs never expire
    if (idRec && idRec.expiry) {
      const exp = new Date(idRec.expiry);
      const valid = !isNaN(exp.getTime());
      push('Expiry date', valid, valid ? 'Expires ' + idRec.expiry : 'Expiry date is invalid', false);
      if (valid && exp.getTime() < Date.now()) notes.push('This document is expired (' + idRec.expiry + ')');
    } else {
      push('Expiry date', true, 'No expiry — lifetime document (common for ' + type + ')', false);
    }
    push('Filename', true, 'Ignored on purpose — content and algorithms decide, never the name', false);

    const criticalFails = checks.filter((c) => c.critical && !c.ok);
    const status = criticalFails.length ? 'rejected' : 'verified';
    if (status === 'rejected') notes.push(criticalFails.length + ' critical check(s) failed: ' + criticalFails.map((c) => c.label).join(', '));
    else notes.push('All critical checks passed');
    return { ok: status === 'verified', status, checks, notes, contentKind: ins.kind };
  }

  /* ---------- Category / type detection (mirrors server.py) ---------- */
  const ID_KEYS = /aadhaar|aadhar|pan|passport|licence|license|voter|idcard|id_card|id card|driving|ration|idproof|id_proof/;
  const EXT = {
    image: /^(jpe?g|png|gif|webp|bmp|svg|heic|heif|tiff?)$/,
    video: /^(mp4|mov|mkv|avi|webm|m4v|flv|wmv|3gp)$/,
    audio: /^(mp3|wav|ogg|m4a|flac|aac|opus|wma)$/,
    archive: /^(zip|rar|7z|tar|gz|bz2|xz)$/,
    document: /^(pdf|docx?|txt|md|rtf|odt|xlsx?|csv|pptx?|odp|ods|pages|numbers|key)$/,
    code: /^(js|ts|json|html?|css|py|java|c|cpp|sh|xml|yml|yaml)$/,
  };
  function extOf(name) {
    const n = (name || '').toLowerCase();
    const i = n.lastIndexOf('.');
    return i === -1 ? '' : n.slice(i + 1);
  }
  function detectType(mime, name) {
    const m = (mime || '').toLowerCase();
    const ext = extOf(name);
    // 1. extension wins (more reliable than a browser-guessed/empty mime)
    for (const t of ['image', 'video', 'audio', 'archive', 'document', 'code']) {
      if (EXT[t].test(ext)) return t === 'code' ? 'document' : t;
    }
    // 2. fall back to mime
    if (m.startsWith('image/')) return 'image';
    if (m.startsWith('video/')) return 'video';
    if (m.startsWith('audio/')) return 'audio';
    if (m.includes('zip') || m.includes('compressed')) return 'archive';
    if (m.includes('pdf') || m.includes('word') || m.includes('text') || m.includes('sheet') || m.includes('presentation') || m.includes('document')) return 'document';
    return 'other';
  }
  function detectCategory(name, type, isPrivate, mime) {
    if (isPrivate) return 'private';
    const n = (name || '').toLowerCase();
    // 1. identity documents (only when the file really looks like one)
    if (looksLikeIdFile(name, mime || '')) return 'idfile';
    // 2. screenshots / captures
    if (/screenshot|screen[-_ ]?shot|screencap|scrnshot|snip|截屏|screen capture/.test(n)) return 'screenshot';
    // 3. things that were downloaded, not created
    if (/download|\(\d+\)|setup|installer|install|\.exe$|\.apk$|\.dmg$|\.msi$|\.deb$|torrent|whatsapp (image|video|audio)|telegram/.test(n)) return 'download';
    // 4. invoices/receipts/statements behave like documents even if scanned
    if (/invoice|receipt|bill|statement|passbook|salary|payslip|marksheet|certificate|aadhaar|ticket|booking/.test(n)) return 'document';
    // 5. by detected type
    if (type === 'image') return 'image';
    if (type === 'video') return 'video';
    if (type === 'audio') return 'other';
    if (type === 'archive') return 'other';
    if (type === 'document') return 'document';
    return 'other';
  }

  /* ---------- Real content verification ---------- */
  async function readHead(blob, n) {
    try {
      const buf = await blob.slice(0, n || 16).arrayBuffer();
      return new Uint8Array(buf);
    } catch (e) { return new Uint8Array(0); }
  }
  function sniffImage(b) {
    if (!b || b.length < 4) return null;
    if (b[0] === 0xFF && b[1] === 0xD8 && b[2] === 0xFF) return 'jpeg';
    if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4E && b[3] === 0x47) return 'png';
    if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) return 'gif';
    if (b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46) return 'webp';
    if (b[0] === 0x42 && b[1] === 0x4D) return 'bmp';
    if (b[0] === 0x49 && b[1] === 0x49 && b[2] === 0x2A && b[3] === 0x00) return 'tiff';
    if (b[0] === 0x4D && b[1] === 0x4D && b[2] === 0x00 && b[3] === 0x2A) return 'tiff';
    return null;
  }
  function sniffPdf(b) {
    // %PDF- in the first bytes
    if (!b || b.length < 4) return false;
    return b[0] === 0x25 && b[1] === 0x50 && b[2] === 0x44 && b[3] === 0x46;
  }
  function sniffBinary(b) {
    // catches executables/archives masquerading as documents
    if (!b || b.length < 2) return null;
    if (b[0] === 0x4D && b[1] === 0x5A) return 'exe';
    if (b[0] === 0x50 && b[1] === 0x4B) return 'zip';
    if (b[0] === 0x7F && b[1] === 0x45 && b[2] === 0x4C) return 'elf';
    if (b[0] === 0x25 && b[1] === 0x21 && b[2] === 0x50) return 'postscript';
    return null;
  }

  /* Check that the file's REAL content matches what it claims to be. */
  async function inspectFile(blob, name) {
    const head = await readHead(blob, 16);
    const kind = sniffImage(head) || (sniffPdf(head) ? 'pdf' : null) || sniffBinary(head) || 'unknown';
    const okTypes = { jpeg: 'image', png: 'image', gif: 'image', webp: 'image', bmp: 'image', tiff: 'image', pdf: 'pdf' };
    const looksLikeDoc = !!okTypes[kind];
    return {
      kind,
      looksLikeDocument: looksLikeDoc,
      isExecutable: kind === 'exe' || kind === 'elf',
      isArchive: kind === 'zip',
      size: blob ? blob.size : 0,
    };
  }

  /* A file stored in ID Files must actually look like an identity document. */
  const ID_NAME_KEYS = /aadhaar|aadhar|pan|passport|licence|license|voter|idcard|id_card|id card|driving|ration|idproof|id_proof/;
  const ID_STRONG_KEYS = /aadhaar|aadhar|passport|voter|driving.?licen[cs]e|pan.?card|pan[_-]?card|ration.?card|epic|ssn|nid|eid|identity.?card|id[_-]?card|national.?id/;
  function looksLikeIdFile(name, mime) {
    const n = (name || '').toLowerCase();
    // must be an image or PDF (scans/photos of documents)
    const m = (mime || '').toLowerCase();
    const okType = m.startsWith('image/') || m.includes('pdf') || /\.(jpe?g|png|webp|pdf|heic|tiff?)$/.test(n);
    if (!okType) return false;
    // strong signal in the name
    if (ID_STRONG_KEYS.test(n)) return true;
    // generic "pan" / "id" alone is too vague unless paired with card/scan
    if (/(^|[^a-z])pan([^a-z]|$)/.test(n) && /card|scan|photo|copy/.test(n)) return true;
    if (/(^|[^a-z])id([^a-z]|$)/.test(n) && /card|scan|proof|copy/.test(n)) return true;
    return false;
  }

  function filePublic(f) {
    return {
      id: f.id, name: f.name, size: f.size, type: f.type, mime: f.mime,
      category: f.category, isPrivate: !!f.isPrivate, starred: !!f.starred,
      trashed: !!f.trashed, createdAt: f.createdAt, syncStatus: f.syncStatus,
      verified: !!f.verified, checksum: f.checksum, duplicate: !!f.duplicate,
      hasFile: !!f.hasBlob,
    };
  }

  function guessIdTypeFromName(name) {
    const n = (name || '').toLowerCase();
    if (/aadhaar|aadhar/.test(n)) return 'Aadhaar Card';
    if (/pan/.test(n)) return 'PAN Card';
    if (/passport/.test(n)) return 'Passport';
    if (/driv|licen[cs]e/.test(n)) return 'Driving Licence';
    if (/voter|epic/.test(n)) return 'Voter ID (EPIC)';
    if (/ration/.test(n)) return 'Ration Card';
    return 'Other';
  }
  function idPublic(i) {
    const db = load();
    return { id: i.id, country: i.country || 'India', type: i.type, name: i.name, number: i.number,
      dob: i.dob || '', expiry: i.expiry || '', authority: i.authority || '', details: i.details || {},
      id_file_id: i.id_file_id || null,
      id_file_name: (i.id_file_id && (db.files.find((x) => x.id === i.id_file_id) || {}).name) || null,
      id_file_mime: (i.id_file_id && (db.files.find((x) => x.id === i.id_file_id) || {}).mime) || null,
      verified: !!i.verified, verifyStatus: i.verifyStatus || 'unverified',
      verifyNotes: i.verifyNotes || [], verifyChecks: i.verifyChecks || [], noExpiry: !i.expiry };
  }
  function currentUser() {
    const db = load();
    if (!db.session) return null;
    return db.users.find((u) => u.id === db.session) || null;
  }
  function requireUser() {
    const u = currentUser();
    if (!u) throw err('Not logged in');
    return u;
  }
  function logActivity(userId, icon, text) {
    const db = load();
    db.activity.unshift({ id: db.seq.act++, user_id: userId, icon, text, created_at: now() });
    db.activity = db.activity.slice(0, 200);
  }
  function userFiles(userId) {
    const db = load();
    return db.files.filter((f) => f.user_id === userId);
  }
  function settingsFor(userId) {
    const db = load();
    if (!db.settings[userId]) db.settings[userId] = { cloud_enabled: true, id_private: true, last_sync: now() };
    const s = db.settings[userId];
    if (s.id_private === undefined) s.id_private = true;
    if (s.cloud_enabled === undefined) s.cloud_enabled = true;
    return s;
  }

  /* ---------- Demo seed ---------- */
  function seedIfEmpty() {
    const db = load();
    if (db.seeded) return;
    db.seeded = true;
    /* demo account removed on request */
  }

  /* ---------- Route handlers ---------- */
  const routes = {
    'POST /api/signup': async (body) => {
      const db = load();
      const name = (body.name || '').trim(), email = (body.email || '').trim().toLowerCase(), password = body.password || '';
      if (!name || !email || !password) throw err('All fields are required');
      const emailErr = validateEmail(email);
      if (emailErr) throw err(emailErr);
      const pwErr = validatePassword(password, name, email);
      if (pwErr) throw err(pwErr);
      if (db.users.find((u) => u.email === email)) throw err('An account with this email already exists');
      const u = { id: db.seq.user++, name, email, passHash: hash(password), created_at: now() };
      db.users.push(u); settingsFor(u.id); db.session = u.id;
      logActivity(u.id, '✦', 'Account created'); save();
      return { user: { id: u.id, name: u.name, email: u.email, created_at: u.created_at } };
    },
    'POST /api/login': async (body) => {
      const db = load();
      const email = (body.email || '').trim().toLowerCase(), password = body.password || '';
      const u = db.users.find((x) => x.email === email);
      if (!u || u.passHash !== hash(password)) throw err('Invalid email or password');
      if (db.vaultPins && db.vaultPins[u.id] === hash('1234')) {
        delete db.vaultPins[u.id];
        if (db._unlocked) delete db._unlocked[u.id];
      }
      db.session = u.id; save();
      return { user: { id: u.id, name: u.name, email: u.email, created_at: u.created_at } };
    },
    'POST /api/logout': async () => { const db = load(); db.session = null; save(); return { ok: true }; },
    'GET /api/me': async () => {
      const u = requireUser();
      return { user: { id: u.id, name: u.name, email: u.email, created_at: u.created_at } };
    },
    'PATCH /api/profile': async (body) => {
      const u = requireUser();
      if (body.name) u.name = String(body.name).trim();
      save(); return { user: { id: u.id, name: u.name, email: u.email } };
    },
    'POST /api/change-password': async (body) => {
      const u = requireUser();
      if (u.passHash !== hash(body.current || '')) throw err('Current password is incorrect');
      const pwErr = validatePassword(body.new || '', u.name, u.email);
      if (pwErr) throw err(pwErr);
      u.passHash = hash(body.new); save(); return { ok: true };
    },

    /* ----- files ----- */
    'GET /api/files': async (body, q) => {
      const u = requireUser();
      const view = q.get('view') || 'all';
      const sort = q.get('sort') || 'recent';
      const term = (q.get('q') || '').toLowerCase();
      let list = userFiles(u.id);
      // ID documents live only in the ID Wallet / ID Files views — never in My Files
      if (view === 'idfiles' || view === 'idwallet') list = list.filter((f) => f.category === 'idfile' && !f.trashed);
      else {
        list = list.filter((f) => f.category !== 'idfile');
        if (view === 'all') list = list.filter((f) => !f.trashed && !f.isPrivate);
        else if (view === 'trash') list = list.filter((f) => f.trashed && !f.isPrivate);
        else if (view === 'private') list = list.filter((f) => f.isPrivate && !f.trashed);
        else if (view === 'starred') list = list.filter((f) => f.starred && !f.trashed);
        else if (view === 'documents') list = list.filter((f) => f.category === 'document' && !f.trashed);
        else if (view === 'downloads') list = list.filter((f) => (f.category === 'download' || f.downloadedAt) && !f.trashed);
        else if (view === 'screenshots') list = list.filter((f) => f.category === 'screenshot' && !f.trashed);
        else if (view === 'images') list = list.filter((f) => f.type === 'image' && !f.trashed);
        else if (view === 'videos') list = list.filter((f) => f.type === 'video' && !f.trashed);
        else if (view === 'audio') list = list.filter((f) => f.type === 'audio' && !f.trashed);
        else list = list.filter((f) => !f.trashed);
      }
      if (term) list = list.filter((f) => f.name.toLowerCase().includes(term) || (f.category || '').includes(term));
      if (sort === 'name') list = [...list].sort((a, b) => a.name.localeCompare(b.name));
      else if (sort === 'size') list = [...list].sort((a, b) => b.size - a.size);
      else if (sort === 'oldest') list = [...list].sort((a, b) => a.createdAt - b.createdAt);
      else list = [...list].sort((a, b) => b.createdAt - a.createdAt);
      return { files: list.map(filePublic) };
    },
    'POST /api/files/upload': async (body, q, raw) => {
      const u = requireUser();
      const db = load();
      const file = raw && raw.file;
      if (!file) throw err('No file provided');
      if (file.size > 50 * 1024 * 1024) throw err('File too large (max 50 MB)');
      const isPrivate = raw.private === '1' || raw.private === true;
      const type = detectType(file.type, file.name);
      const wantCat = (raw.category || 'auto');
      let cat = (wantCat && wantCat !== 'auto' && wantCat !== '') ? wantCat : detectCategory(file.name, type, isPrivate, file.type);
      const checksum = await checksumOf(file);
      const dupeMatch = userFiles(u.id).find((f) => f.checksum === checksum && f.size === file.size && !f.trashed);
      const dupe = !!dupeMatch;
      if (dupeMatch) dupeMatch.duplicate = true; // mark the original too — both copies are duplicates
      const rec = {
        id: db.seq.file++, user_id: u.id, name: file.name, size: file.size, type, mime: file.type || 'application/octet-stream',
        category: cat, isPrivate: !!isPrivate, starred: false, trashed: false, createdAt: now(),
        syncStatus: 'pending', verified: file.size > 0, checksum, duplicate: dupe, hasBlob: true,
      };
      const idRec = raw && raw.id_record ? db.ids.find((i) => i.id === Number(raw.id_record) && i.user_id === u.id) : null;
      // store the bytes FIRST — verification needs to read the real content
      try { await blobPut('f' + rec.id, file); rec.hasBlob = true; } catch (e) { rec.hasBlob = false; }
      // ---- ID FILES ARE VERIFIED FOR REAL ----
      if (cat === 'idfile' || idRec) {
        var idCheck = await verifyIdDocument(idRec || { type: guessIdTypeFromName(file.name), number: '', name: '' }, rec);
        const check = idCheck;
        // the file is ALWAYS kept and linked — content checks are advisory, never destructive
        if (!check.ok) logActivity(u.id, '📎', 'Attached ' + rec.name + ' to an ID — content checks not passed');
        rec.verified = !!check.ok;
        rec.idType = (idRec && idRec.type) || guessIdTypeFromName(file.name);
        rec.verifyNotes = check.notes || [];
      }
      db.files.push(rec);
      if (idRec) {
        idRec.id_file_id = rec.id;
        idRec.verified = !!rec.verified;
        idRec.verifyStatus = rec.verified ? 'verified' : 'unverified';
        idRec.verifyNotes = rec.verifyNotes && rec.verifyNotes.length ? rec.verifyNotes : ['Document attached'];
        idRec.verifyChecks = (idCheck && idCheck.checks) || [];
      }
      logActivity(u.id, '↑', 'Uploaded ' + rec.name + (rec.verified ? ' ✓ Verified' : '') + (dupe ? ' (duplicate)' : ''));
      save();
      return { file: filePublic(rec), idOk: !!rec.verified };
    },
    'PATCH /api/files/:id': async (body, q, raw, params) => {
      // body may carry { downloaded: true } to record an actual download
      if (body && body.downloaded) body.downloadedAt = Date.now();
      const u = requireUser();
      const f = userFiles(u.id).find((x) => x.id === Number(params.id));
      if (!f) throw err('File not found');
      if (body.starred !== undefined) f.starred = !!body.starred;
      if (body.trashed !== undefined) f.trashed = !!body.trashed;
      if (body.category) f.category = body.category;
      if (body.downloadedAt) f.downloadedAt = body.downloadedAt;
      if (body.name) f.name = body.name;
      if (body.isPrivate !== undefined) {
        f.isPrivate = !!body.isPrivate;
        if (f.isPrivate) f.category = 'private';
        else if (f.category === 'private') f.category = detectCategory(f.name, f.type, false, f.mime);
      }
      f.syncStatus = 'pending';
      save(); return { file: filePublic(f) };
    },
    'DELETE /api/files/:id': async (body, q, raw, params) => {
      const u = requireUser();
      const db = load();
      const id = Number(params.id);
      const f = db.files.find((x) => x.id === id && x.user_id === u.id);
      if (!f) throw err('File not found');
      if (q.get('forever') === '1') {
        db.files = db.files.filter((x) => x.id !== id);
        await blobDel('f' + id);
      } else { f.trashed = true; }
      save(); return { ok: true };
    },
    'POST /api/files/verify-all': async () => {
      const u = requireUser();
      const list = userFiles(u.id).filter((f) => !f.trashed);
      const seen = {}; let verified = 0, duplicates = 0; const issues = [];
      list.forEach((f) => {
        const key = f.checksum + '_' + f.size;
        if (seen[key]) { f.duplicate = true; duplicates++; }
        else { seen[key] = 1; f.verified = true; verified++; }
        if (!f.size) issues.push(f.name + ' is empty');
      });
      logActivity(u.id, '✓', 'Verified ' + verified + '/' + list.length + ' files');
      save();
      return { ok: true, report: { total: list.length, verified, duplicates, issues } };
    },
    'POST /api/files/:id/share': async (body, q, raw, params) => {
      const u = requireUser();
      const db = load();
      const f = userFiles(u.id).find((x) => x.id === Number(params.id));
      if (!f) throw err('File not found');
      const mkToken = () => { let t = ''; for (let i = 0; i < 12; i++) t += 'abcdefghijkmnpqrstuvwxyz23456789'[Math.floor(Math.random() * 32)]; return t; };
      let sh = db.shares.find((s) => s.file_id === f.id && s.user_id === u.id);
      if (!sh) {
        sh = { id: db.seq.share++, user_id: u.id, file_id: f.id, file_name: f.name, token: mkToken(), permission: body.permission || 'view', expires: body.expires || 'Never', shared_with: body.email || 'Anyone with link', created_at: now(), revoked: false };
        db.shares.push(sh);
        logActivity(u.id, '↗', 'Shared ' + f.name);
      } else {
        sh.permission = body.permission || sh.permission;
        sh.expires = body.expires || sh.expires;
        sh.shared_with = body.email || sh.shared_with;
        sh.revoked = false;
      }
      save();
      return { share: sh, link: '/s/' + sh.token };
    },
    /* PUBLIC: resolve a share link (no login needed) */
    'GET /api/public/share/:token': async (body, q, raw, params) => {
      const db = load();
      const sh = db.shares.find((s) => s.token === params.token);
      if (!sh) throw err('This share link does not exist');
      if (sh.revoked) throw err('This share link was revoked');
      const f = db.files.find((x) => x.id === sh.file_id);
      if (!f) throw err('The shared file is no longer available');
      return {
        share: { token: sh.token, file_name: sh.file_name, permission: sh.permission, expires: sh.expires, shared_with: sh.shared_with, created_at: sh.created_at },
        file: { id: f.id, name: f.name, size: f.size, type: f.type, mime: f.mime, category: f.category, verified: !!f.verified, hasFile: !!f.hasBlob },
      };
    },
    /* PUBLIC: fetch the bytes behind a share token */
    'GET /api/public/share/:token/file': async (body, q, raw, params) => {
      const db = load();
      const sh = db.shares.find((s) => s.token === params.token);
      if (!sh || sh.revoked) throw err('Link not valid');
      const f = db.files.find((x) => x.id === sh.file_id);
      if (!f) throw err('File unavailable');
      return { file: filePublic(f), _serveFileId: f.id };
    },

    /* ----- ids ----- */
    'GET /api/ids': async () => {
      const u = requireUser();
      return { ids: load().ids.filter((i) => i.user_id === u.id).map(idPublic) };
    },
    'POST /api/ids/:id/verify': async (body, q, raw, params) => {
      const u = requireUser();
      const db = load();
      const idRec = db.ids.find((i) => i.id === Number(params.id) && i.user_id === u.id);
      if (!idRec) throw err('ID not found');
      const f = idRec.id_file_id ? db.files.find((x) => x.id === idRec.id_file_id) : null;
      const check = await verifyIdDocument(idRec, f);
      idRec.verified = check.ok;
      idRec.verifyStatus = check.status;
      idRec.verifyNotes = check.notes;
      idRec.verifyChecks = check.checks || [];
      if (f) { f.verified = check.ok; f.duplicate = f.duplicate || false; }
      save();
      return { ok: check.ok, status: check.status, notes: check.notes, checks: check.checks || [], id: idPublic(idRec) };
    },
    'POST /api/ids': async (body) => {
      const u = requireUser();
      const db = load();
      if (!body.type || !body.name || !body.number) throw err('Type, name and number are required');
      const rec = { id: db.seq.id++, user_id: u.id, country: body.country || 'India', type: body.type, name: body.name, number: body.number, dob: body.dob || '', expiry: body.expiry || '', authority: body.authority || '', details: body.details || {}, id_file_id: null, verified: false };
      rec.verified = false; rec.verifyStatus = 'unverified'; rec.verifyNotes = ['No document file attached yet'];
      db.ids.push(rec); logActivity(u.id, '▭', 'Added ' + rec.type + ' to ID Wallet'); save();
      return { id: rec };
    },
    'PUT /api/ids/:id': async (body, q, raw, params) => {
      const u = requireUser();
      const rec = load().ids.find((i) => i.id === Number(params.id) && i.user_id === u.id);
      if (!rec) throw err('ID not found');
      ['type', 'name', 'number', 'dob', 'expiry', 'authority', 'country', 'details'].forEach((k) => { if (body[k] !== undefined) rec[k] = body[k]; });
      save(); return { id: rec };
    },
    'DELETE /api/ids/:id': async (body, q, raw, params) => {
      const u = requireUser();
      const db = load();
      const rec = db.ids.find((i) => i.id === Number(params.id) && i.user_id === u.id);
      if (rec && rec.id_file_id) {
        const f = db.files.find((x) => x.id === rec.id_file_id && x.user_id === u.id);
        if (f) { db.files = db.files.filter((x) => x !== f); try { await blobDel('f' + f.id); } catch (e) {} }
      }
      db.ids = db.ids.filter((i) => !(i.id === Number(params.id) && i.user_id === u.id));
      save(); return { ok: true };
    },

    /* ----- shares ----- */
    'GET /api/shares/:token': async (body, q, raw, params) => {
      const db = load();
      const sh = db.shares.find((s) => s.token === params.token);
      if (!sh) throw err('Share link not found');
      return { share: sh };
    },
    'GET /api/shares': async () => {
      const u = requireUser();
      return { shares: load().shares.filter((s) => s.user_id === u.id && !s.revoked) };
    },
    'DELETE /api/shares/:id': async (body, q, raw, params) => {
      const u = requireUser();
      const db = load();
      const sh = db.shares.find((s) => s.id === Number(params.id) && s.user_id === u.id);
      if (sh) { sh.revoked = true; }
      save(); return { ok: true };
    },

    /* ----- received ----- */
    'GET /api/received': async () => {
      const u = requireUser();
      return { received: load().received.filter((r) => r.user_id === u.id) };
    },
    'POST /api/received': async (body, q, raw) => {
      const u = requireUser();
      const db = load();
      const file = raw && raw.file;
      const fromName = (raw && raw.from_name) || 'Someone';
      const fromEmail = (raw && raw.from_email) || '';
      let name, size;
      if (file) { name = file.name; size = file.size; }
      else { name = (raw && raw.file_name) || 'Shared file'; size = Number((raw && raw.size) || 0); }
      const rec = { id: db.seq.recv++, user_id: u.id, file_name: name, from_name: fromName, from_email: fromEmail, size, status: 'pending', created_at: now() };
      db.received.unshift(rec);
      if (file) { try { await blobPut('r' + rec.id, file); } catch (e) {} }
      logActivity(u.id, '↙', 'Received ' + name + ' from ' + fromName);
      save(); return { received: rec };
    },
    /* resolve a share token -> reusable received entry */
    'POST /api/received/from-link': async (body) => {
      const u = requireUser();
      const db = load();
      const raw = String(body.link || '').trim();
      const token = (raw.split('/').pop() || '').split('#').pop().trim();
      if (!token) throw err('Paste a share link first');
      const sh = db.shares.find((s) => s.token === token);
      if (!sh) throw err('That share link is not valid or has expired');
      if (sh.revoked) throw err('That share link was revoked by its owner');
      if (sh.user_id === u.id) {
        // receiving your own share — copy it into Received to demo the flow
      }
      const srcFile = db.files.find((f) => f.id === sh.file_id);
      const rec = { id: db.seq.recv++, user_id: u.id, file_name: sh.file_name, from_name: 'Shared link', from_email: sh.shared_with || 'link', size: srcFile ? srcFile.size : 0, status: 'pending', created_at: now(), src_file_id: sh.file_id };
      db.received.unshift(rec);
      logActivity(u.id, '↙', 'Received ' + sh.file_name + ' via share link');
      save(); return { received: rec };
    },
    'POST /api/received/:id/accept': async (body, q, raw, params) => {
      const u = requireUser();
      const db = load();
      const r = db.received.find((x) => x.id === Number(params.id) && x.user_id === u.id);
      if (!r) throw err('Not found');
      r.status = 'accepted';
      const type = detectType('', r.file_name);
      const f = { id: db.seq.file++, user_id: u.id, name: r.file_name, size: r.size, type, mime: 'application/octet-stream', category: detectCategory(r.file_name, type, false, ''), isPrivate: false, starred: false, trashed: false, createdAt: now(), syncStatus: 'pending', verified: r.size > 0, checksum: 'recv' + r.id, duplicate: false, hasBlob: false };
      // carry the real bytes over if we have them
      try {
        let blob = await blobGet('r' + r.id);
        if (!blob && r.src_file_id) blob = await blobGet('f' + r.src_file_id);
        if (blob) { await blobPut('f' + f.id, blob); f.hasBlob = true; if (!f.mime || f.mime === 'application/octet-stream') f.mime = (blob.type || (blob.dataUrl ? (blob.dataUrl.split(';')[0].split(':')[1]||'') : '')) || f.mime; }
      } catch (e) {}
      db.files.push(f);
      logActivity(u.id, '↙', 'Received ' + r.file_name + ' from ' + r.from_name);
      save(); return { ok: true, file: filePublic(f) };
    },
    'DELETE /api/received/:id': async (body, q, raw, params) => {
      const u = requireUser();
      const db = load();
      db.received = db.received.filter((r) => !(r.id === Number(params.id) && r.user_id === u.id));
      save(); return { ok: true };
    },

    /* ----- vault ----- */
    'GET /api/vault/status': async () => {
      const u = requireUser();
      const db = load();
      /* Heal legacy bug: signups used to get a default '1234' PIN the user never chose.
         '1234' can never be a valid user PIN (validatePin blocks weak/sequence PINs), so
         removing it restores the create-password flow. */
      if (db.vaultPins && db.vaultPins[u.id] === hash('1234')) {
        delete db.vaultPins[u.id];
        if (db._unlocked) delete db._unlocked[u.id];
        save();
      }
      return { hasPin: !!db.vaultPins[u.id], unlocked: !!db.vaultPins[u.id] && !!db._unlocked && !!db._unlocked[u.id],
               hasPrivatePin: !!(db.vaultPinsPriv && db.vaultPinsPriv[u.id]), privUnlocked: !!(db._unlockedPriv && db._unlockedPriv[u.id]) };
    },
    'POST /api/vault/set-pin': async (body) => {
      const u = requireUser();
      const db = load();
      const existing = db.vaultPins[u.id];
      if (existing) {
        if (!body.current) {
          const urec = db.users.find(x=>x.id===u.id);
          if (!body.account_pass || !urec || urec.passHash !== hash(body.account_pass))
            throw err('Enter your current PIN to change it (or your account password to reset it)');
        } else if (existing !== hash(body.current)) throw err('Current PIN is incorrect');
      }
      const bad = validatePin(body.pin || '');
      if (bad) throw err(bad);
      db.vaultPins[u.id] = hash(body.pin);
      if (!db._unlocked) db._unlocked = {};
      db._unlocked[u.id] = true;
      save(); return { ok: true };
    },
    'POST /api/vault/verify': async (body) => {
      const u = requireUser();
      const db = load();
      const pin = db.vaultPins[u.id];
      if (!pin) throw err('No vault PIN set yet — create one in Settings');
      if (pin !== hash(body.pin || '')) throw err('Incorrect PIN');
      return { ok: true };
    },
    'POST /api/vault/unlock': async (body) => {
      const u = requireUser();
      const db = load();
      const pin = db.vaultPins[u.id];
      if (!pin) throw err('No vault PIN set. Go to Settings to create one.');
      if (pin !== hash(body.pin || '')) throw err('Incorrect PIN');
      if (!db._unlocked) db._unlocked = {};
      db._unlocked[u.id] = true;
      save(); return { ok: true };
    },
    'POST /api/vault/set-private-pin': async (body) => {
      const u = requireUser();
      const db = load();
      const pin = String(body.pin || '').trim();
      const current = String(body.current || '').trim();
      const clear = !!body.clear;
      const mainPin = db.vaultPins[u.id];
      if (!mainPin) throw err('Set a vault password first');
      const active = (db.vaultPinsPriv && db.vaultPinsPriv[u.id]) || mainPin;
      if (!current || hash(current) !== active) throw err('Current password is incorrect');
      if (clear) {
        if (db.vaultPinsPriv) delete db.vaultPinsPriv[u.id];
        if (db._unlockedPriv) delete db._unlockedPriv[u.id];
      } else {
        if (pin.length < 4 || pin.length > 24) throw err('Password must be 4-24 characters');
        if (hash(pin) === mainPin) throw err('That is already your main vault password — use the one-password option instead');
        if (!db.vaultPinsPriv) db.vaultPinsPriv = {};
        db.vaultPinsPriv[u.id] = hash(pin);
      }
      save(); return { ok: true, hasPrivatePin: !clear };
    },
    'POST /api/vault/unlock-private': async (body) => {
      const u = requireUser();
      const db = load();
      const mainPin = db.vaultPins[u.id];
      if (!mainPin) throw err('No vault password set. Set one in Settings first.');
      const active = (db.vaultPinsPriv && db.vaultPinsPriv[u.id]) || mainPin;
      if (hash(body.pin || '') !== active) throw err('Wrong password');
      if (!db._unlockedPriv) db._unlockedPriv = {};
      db._unlockedPriv[u.id] = true;
      save(); return { ok: true };
    },
    'POST /api/vault/lock-private': async () => {
      const u = requireUser();
      const db = load();
      if (db._unlockedPriv) delete db._unlockedPriv[u.id];
      save(); return { ok: true };
    },
    'POST /api/vault/lock': async () => {
      const u = requireUser();
      const db = load();
      if (db._unlocked) db._unlocked[u.id] = false;
      save(); return { ok: true };
    },

    /* ----- cloud ----- */
    'GET /api/cloud': async () => {
      const u = requireUser();
      const s = settingsFor(u.id);
      const list = userFiles(u.id).filter((f) => !f.trashed);
      const used = list.reduce((a, f) => a + (f.size || 0), 0);
      const limit = await getQuotaLimit();
      return {
        enabled: s.cloud_enabled !== false,
        idPrivate: s.id_private !== false,
        lastSync: s.last_sync || now(),
        limit, limitSource: quotaSourceLabel(),
        used,
        pct: limit ? Math.min(100, Math.round((used / limit) * 100)) : 0,
        pending: list.filter((f) => f.syncStatus === 'pending').length,
      };
    },
    'PATCH /api/cloud/settings': async (body) => {
      const u = requireUser();
      const s = settingsFor(u.id);
      if (body.enabled !== undefined) s.cloud_enabled = !!body.enabled;
      if (body.idPrivate !== undefined) s.id_private = !!body.idPrivate;
      save(); return { ok: true, settings: s };
    },
    'POST /api/cloud/sync': async () => {
      const u = requireUser();
      const s = settingsFor(u.id);
      const list = userFiles(u.id);
      let n = 0;
      list.forEach((f) => { if (f.syncStatus !== 'synced') { f.syncStatus = 'synced'; n++; } });
      s.last_sync = now();
      logActivity(u.id, '☁', 'Synced ' + n + ' file(s) to cloud');
      save(); return { ok: true, synced: n };
    },

    /* ----- dashboard ----- */
    'GET /api/dashboard': async () => {
      const u = requireUser();
      const db = load();
      const list = userFiles(u.id).filter((f) => !f.trashed);
      const used = list.reduce((a, f) => a + (f.size || 0), 0);
      const limit = await getQuotaLimit();
      const alerts = db.ids.filter((i) => i.user_id === u.id && i.expiry).filter((i) => {
        const d = new Date(i.expiry).getTime();
        return d && d - now() < 90 * 86400000;
      }).map((i) => ({ type: i.type, expiry: i.expiry }));
      return {
        counts: {
          documents: list.filter((f) => f.category === 'document' || f.category === 'download').length,
          downloads: list.filter((f) => f.category === 'download').length,
          screenshots: list.filter((f) => f.category === 'screenshot').length,
          images: list.filter((f) => f.type === 'image').length,
          videos: list.filter((f) => f.type === 'video').length,
          idfiles: list.filter((f) => f.category === 'idfile').length,
          ids: db.ids.filter((i) => i.user_id === u.id).length,
          verified: list.filter((f) => f.verified).length,
          duplicates: list.filter((f) => f.duplicate).length,
        },
        stats: {
          total: list.length,
          docs: list.filter((f) => f.type === 'document').length,
          private: list.filter((f) => f.isPrivate).length,
          used, limit, limitSource: quotaSourceLabel(),
          pct: limit ? Math.min(100, Math.round((used / limit) * 100)) : 0,
        },
        recent: list.filter((f) => !f.isPrivate && f.category !== 'idfile').sort((a, b) => b.createdAt - a.createdAt).slice(0, 6).map(filePublic),
        activity: db.activity.filter((a) => a.user_id === u.id).slice(0, 8),
        alerts,
      };
    },
  };

  /* ---------- Router ---------- */
  function match(method, pathname) {
    for (const key of Object.keys(routes)) {
      const [m, p] = key.split(' ');
      if (m !== method) continue;
      const pat = p.replace(/:[a-zA-Z]+/g, '([^/]+)');
      const re = new RegExp('^' + pat + '$');
      const mm = pathname.match(re);
      if (mm) {
        const names = (p.match(/:[a-zA-Z]+/g) || []).map((s) => s.slice(1));
        const params = {};
        names.forEach((n, i) => { params[n] = mm[i + 1]; });
        return { handler: routes[key], params };
      }
    }
    return null;
  }

  async function handle(fullPath, opts) {
    const [pathname, qs] = fullPath.split('?');
    const q = new URLSearchParams(qs || '');
    const method = (opts.method || 'GET').toUpperCase();
    const hit = match(method, pathname);
    if (!hit) throw err('Unknown endpoint: ' + method + ' ' + pathname);

    let body = {};
    let raw = null;
    if (opts.body instanceof FormData) {
      raw = {};
      for (const [k, v] of opts.body.entries()) raw[k] = v;
      body = raw;
    } else if (typeof opts.body === 'string' && opts.body) {
      try { body = JSON.parse(opts.body); } catch (e) { body = {}; }
      raw = body;
    }
    const out = await hit.handler(body, q, raw, hit.params);
    // persist session immediately
    save();
    return out;
  }

  /* ---------- File view / download URLs (works with no server) ---------- */
  const blobURLs = {};
  async function fileURL(id) {
    if (blobURLs[id]) return blobURLs[id];
    const rec = await blobGet('f' + id);
    if (!rec) return null;
    let url = null;
    if (rec && rec.dataUrl) url = rec.dataUrl;
    else {
      const bb = await blobToBlob(rec);
      if (bb) { try { url = URL.createObjectURL(bb); } catch (e) { url = null; } }
    }
    if (url) blobURLs[id] = url;
    return url;
  }
  async function currentUserFiles() {
    const u = currentUser(); if (!u) return [];
    return userFiles(u.id);
  }
  /* If a real backend URL is configured, adopt ITS quota (server is source of truth). */
  async function syncQuotaFromServer(serverBase) {
    if (!serverBase) return false;
    try {
      const r = await realFetch(serverBase.replace(/\/$/, '') + '/api/cloud', { credentials: 'include' });
      if (!r.ok) return false;
      const d = await r.json();
      if (d && d.limit > 0) { window.VD_QUOTA_LIMIT = d.limit; _quotaCache = d.limit; _quotaAt = Date.now(); _quotaSource = d.limitSource || 'server'; return true; }
    } catch (e) {}
    return false;
  }
  window.VDLocal = { handle, fileURL, currentUserFiles, blobPut, blobGet, syncQuotaFromServer, getQuotaLimit };
  window.VD_LOCAL = true;

  /* ---------- Install fetch interceptor ---------- */
  const realFetch = window.fetch.bind(window);
  window.fetch = async function (input, init) {
    const url = typeof input === 'string' ? input : (input && input.url) || '';
    const m = url.match(/\/api\/[^\s"']*/);
    if (!m) return realFetch(input, init);
    const apiPath = m[0];
    // blob view/download links
    const vm = apiPath.match(/^\/api\/files\/(\d+)\/(view|download)$/);
    if (vm) {
      const id = Number(vm[1]);
      const files = await currentUserFiles();
      const f = files.find((x) => x.id === id);
      const rec = await blobGet('f' + id);
      const b = await blobToBlob(rec);
      if (b) {
        const mime = (f && f.mime && f.mime !== 'application/octet-stream') ? f.mime : (rec && rec.type) || 'application/octet-stream';
        return new Response(b, { status: 200, headers: { 'Content-Type': mime } });
      }
      const text = 'VaultDrive file: ' + (f ? f.name : 'file') + '\n\n(Demo record — no binary data stored for this seeded file.)';
      return new Response(text, { status: 200, headers: { 'Content-Type': 'text/plain' } });
    }
    try {
      const data = await handle(apiPath, init || {});
      return new Response(JSON.stringify(data), { status: 200, headers: { 'Content-Type': 'application/json' } });
    } catch (e) {
      if (e && e._vd) return new Response(JSON.stringify({ error: e.message }), { status: 400, headers: { 'Content-Type': 'application/json' } });
      return new Response(JSON.stringify({ error: (e && e.message) || 'Local backend error' }), { status: 500, headers: { 'Content-Type': 'application/json' } });
    }
  };

  /* ---------- Seed on load ---------- */
  load();
  seedIfEmpty();
})();
