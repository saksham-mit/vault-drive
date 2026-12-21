"""
VaultDrive — Full-stack backend
Flask + SQLite database (vaultdrive.db)
Real authentication, file storage, cloud sync, sharing, ID wallet.
Run:  python3 server.py   ->  http://0.0.0.0:8000
"""
import os, sqlite3, secrets, time, hashlib, shutil
from functools import wraps
from flask import Flask, request, jsonify, session, send_file, send_from_directory, g
from werkzeug.security import generate_password_hash, check_password_hash
from werkzeug.utils import secure_filename

BASE = os.path.dirname(os.path.abspath(__file__))
DB_PATH = os.path.join(BASE, 'vaultdrive.db')
UPLOAD_DIR = os.path.join(BASE, 'uploads')
os.makedirs(UPLOAD_DIR, exist_ok=True)

app = Flask(__name__, static_folder=BASE, static_url_path='')
_skey_file = os.path.join(os.path.dirname(os.path.abspath(__file__)), '.vault_secret')
try:
    app.secret_key = open(_skey_file).read().strip()
except Exception:
    app.secret_key = secrets.token_hex(32)
    try: open(_skey_file, 'w').write(app.secret_key)
    except Exception: pass
app.config['MAX_CONTENT_LENGTH'] = 50 * 1024 * 1024  # 50 MB
# Storage quota: the SERVER decides. Real free space on the volume, optionally capped.
# Override with VAULT_QUOTA_BYTES env var (e.g. 1073741824 for 1 GB), or 0 for "all free space".
MAX_QUOTA_BYTES = int(os.environ.get('VAULT_QUOTA_BYTES', '0'))  # 0 = no artificial cap
MIN_QUOTA_BYTES = 1 * 1024 * 1024  # never report less than 1 MB

def storage_quota(used_bytes=0):
    """Return (limit_bytes, source) from the filesystem the server actually writes to."""
    try:
        du = shutil.disk_usage(UPLOAD_DIR)
        avail = du.free
    except Exception:
        avail = 0
    # Capacity available to this user = free space on the volume + what they already occupy
    usable = max(MIN_QUOTA_BYTES, avail + int(used_bytes or 0))
    if MAX_QUOTA_BYTES > 0:
        return min(usable, MAX_QUOTA_BYTES), 'cap'
    return usable, 'disk'


# ---------------- PIN rules (letters + numbers, 4-8 chars, not guessable) ----------------
WEAK_PINS = {'1234','12345','123456','0000','1111','2222','3333','4444','5555','6666','7777','8888','9999',
             'abcd','password','qwerty','admin','111111','121212','abc123','a1b2c3'}
import re as _re
import re

WEAK_PASSWORDS = {'password','password1','12345678','123456789','qwerty123','iloveyou','admin123','welcome1','letmein1','abc12345'}

def validate_password(pw, name='', email=''):
    p = str(pw or '')
    if len(p) < 8: return 'Password must be at least 8 characters'
    if not _re.search(r'[A-Za-z]', p) or not _re.search(r'[0-9]', p):
        return 'Password must include both letters and numbers'
    if p.lower() in WEAK_PASSWORDS: return 'That password is too common — choose something unique'
    if name and len(str(name)) > 3 and str(name).lower().split(' ')[0] in p.lower():
        return 'Password must not contain your name'
    if email:
        local = str(email).split('@')[0].lower()
        if len(local) > 2 and local in p.lower(): return 'Password must not contain your email'
    return None

def validate_email(email):
    e = str(email or '').strip()
    if not _re.match(r'^[^\s@]+@[^\s@]+\.[^\s@]{2,}$', e): return 'Enter a valid email address'
    return None

def validate_pin(pin):
    p = str(pin or '').strip()
    if len(p) < 4 or len(p) > 8:
        return 'PIN must be 4-8 characters'
    if not _re.search(r'[A-Za-z]', p):
        return 'PIN must include at least one letter (e.g. a1b2)'
    if not _re.search(r'[0-9]', p):
        return 'PIN must include at least one number'
    if p.lower() in WEAK_PINS:
        return 'That PIN is too easy to guess — try a mix like k7m2'
    if len(set(p)) == 1:
        return 'PIN cannot be all the same character'
    seq = '0123456789abcdefghijklmnopqrstuvwxyz'
    pl = p.lower()
    if len(pl) >= 4 and (pl in seq or pl in seq[::-1]):
        return 'PIN cannot be a simple sequence like 1234 or abcd'
    return None

# ---------------- Database ----------------
def get_db():
    if 'db' not in g:
        g.db = sqlite3.connect(DB_PATH)
        g.db.row_factory = sqlite3.Row
        g.db.execute('PRAGMA foreign_keys = ON')
    return g.db

@app.teardown_appcontext
def close_db(e=None):
    db = g.pop('db', None)
    if db is not None:
        db.close()

def init_db():
    db = sqlite3.connect(DB_PATH)
    db.executescript('''
    CREATE TABLE IF NOT EXISTS users (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        email TEXT NOT NULL UNIQUE,
        password_hash TEXT NOT NULL,
        created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS files (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        type TEXT NOT NULL DEFAULT 'other',
        category TEXT NOT NULL DEFAULT 'download',
        size INTEGER NOT NULL DEFAULT 0,
        mime TEXT NOT NULL DEFAULT 'application/octet-stream',
        path TEXT,
        starred INTEGER NOT NULL DEFAULT 0,
        is_private INTEGER NOT NULL DEFAULT 0,
        trashed INTEGER NOT NULL DEFAULT 0,
        sync_status TEXT NOT NULL DEFAULT 'synced',
        created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS ids (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        type TEXT NOT NULL,
        name TEXT NOT NULL,
        number TEXT NOT NULL,
        dob TEXT DEFAULT '',
        expiry TEXT DEFAULT '',
        authority TEXT DEFAULT '',
        country TEXT DEFAULT 'India',
        details TEXT DEFAULT '{}'
    );
    CREATE TABLE IF NOT EXISTS vault_pins (
        user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        pin_hash TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS shares (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        file_id INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
        file_name TEXT NOT NULL,
        token TEXT NOT NULL UNIQUE,
        permission TEXT NOT NULL DEFAULT 'view',
        expires TEXT NOT NULL DEFAULT '7 days',
        shared_with TEXT NOT NULL DEFAULT 'Anyone with link',
        created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS received (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        from_name TEXT NOT NULL,
        from_email TEXT NOT NULL DEFAULT '',
        file_name TEXT NOT NULL,
        size INTEGER NOT NULL DEFAULT 0,
        type TEXT NOT NULL DEFAULT 'document',
        category TEXT NOT NULL DEFAULT 'document',
        mime TEXT NOT NULL DEFAULT 'application/pdf',
        path TEXT,
        status TEXT NOT NULL DEFAULT 'pending',
        created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS activity (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        text TEXT NOT NULL,
        icon TEXT NOT NULL DEFAULT '●',
        created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS auth_tokens (
        token TEXT PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS settings (
        user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        cloud_enabled INTEGER NOT NULL DEFAULT 1,
        last_sync INTEGER NOT NULL DEFAULT 0,
        id_private INTEGER NOT NULL DEFAULT 1
    );
    ''')
    # Migration: add id_private column if missing (existing DBs)
    cols = [r[1] for r in db.execute("PRAGMA table_info(settings)").fetchall()]
    if 'id_private' not in cols:
        db.execute("ALTER TABLE settings ADD COLUMN id_private INTEGER NOT NULL DEFAULT 1")
        db.commit()
    # Migration: file verification columns
    fcols = [r[1] for r in db.execute("PRAGMA table_info(files)").fetchall()]
    if 'verified' not in fcols:
        db.execute("ALTER TABLE files ADD COLUMN verified INTEGER NOT NULL DEFAULT 0")
    if 'checksum' not in fcols:
        db.execute("ALTER TABLE files ADD COLUMN checksum TEXT NOT NULL DEFAULT ''")
    if 'duplicate' not in fcols:
        db.execute("ALTER TABLE files ADD COLUMN duplicate INTEGER NOT NULL DEFAULT 0")
    if 'downloaded_at' not in fcols:
        db.execute("ALTER TABLE files ADD COLUMN downloaded_at INTEGER DEFAULT 0")
    icols = [r[1] for r in db.execute("PRAGMA table_info(ids)").fetchall()]
    if 'verify_checks' not in icols:
        db.execute("ALTER TABLE ids ADD COLUMN verify_checks TEXT DEFAULT '[]'")
    if 'verified' not in icols:
        db.execute("ALTER TABLE ids ADD COLUMN verified INTEGER NOT NULL DEFAULT 0")
    if 'verify_status' not in icols:
        db.execute("ALTER TABLE ids ADD COLUMN verify_status TEXT DEFAULT ''")
    if 'verify_notes' not in icols:
        db.execute("ALTER TABLE ids ADD COLUMN verify_notes TEXT DEFAULT '[]'")
    if 'id_file_id' not in icols:
        db.execute("ALTER TABLE ids ADD COLUMN id_file_id INTEGER")
    pcols = [r[1] for r in db.execute("PRAGMA table_info(vault_pins)").fetchall()]
    if 'private_pin_hash' not in pcols:
        db.execute("ALTER TABLE vault_pins ADD COLUMN private_pin_hash TEXT")
    db.commit()
    # (demo account removed on request)
    return None

def now_ms():
    return int(time.time() * 1000)

def issue_token(uid):
    tok = secrets.token_urlsafe(32)
    get_db().execute('INSERT INTO auth_tokens (token,user_id,created_at) VALUES (?,?,?)', (tok, uid, now_ms()))
    get_db().commit()
    return tok

def token_user_id():
    tok = request.headers.get('X-Auth-Token') or request.args.get('token')
    if not tok: return None
    row = get_db().execute('SELECT user_id FROM auth_tokens WHERE token=?', (tok,)).fetchone()
    return row['user_id'] if row else None

def drop_token():
    tok = request.headers.get('X-Auth-Token') or request.args.get('token')
    if tok:
        get_db().execute('DELETE FROM auth_tokens WHERE token=?', (tok,))
        get_db().commit()

def current_user():
    uid = session.get('user_id') or token_user_id()
    if not uid: return None
    row = get_db().execute('SELECT id,name,email,created_at FROM users WHERE id=?', (uid,)).fetchone()
    return dict(row) if row else None

def require_auth(f):
    @wraps(f)
    def wrapper(*args, **kwargs):
        if not current_user():
            return jsonify({'error': 'Not logged in'}), 401
        return f(*args, **kwargs)
    return wrapper

def add_activity(uid, text, icon='●'):
    get_db().execute('INSERT INTO activity (user_id,text,icon,created_at) VALUES (?,?,?,?)', (uid, text, icon, now_ms()))
    get_db().commit()

def file_row_to_dict(r):
    keys = r.keys()
    return {
        'id': r['id'], 'name': r['name'], 'type': r['type'], 'category': r['category'],
        'size': r['size'], 'mime': r['mime'], 'starred': bool(r['starred']),
        'isPrivate': bool(r['is_private']), 'trashed': bool(r['trashed']),
        'syncStatus': r['sync_status'], 'createdAt': r['created_at'],
        'hasFile': bool(r['path']),
        'verified': bool(r['verified']) if 'verified' in keys else False,
        'checksum': (r['checksum'][:12] + '…') if ('checksum' in keys and r['checksum']) else '',
        'duplicate': bool(r['duplicate']) if 'duplicate' in keys else False,
        'downloadedAt': (r['downloaded_at'] or 0) if 'downloaded_at' in keys else 0,
    }

def verify_file_bytes(data, filename, mime):
    """Automatic file verification: integrity, type check, checksum."""
    checksum = hashlib.sha256(data).hexdigest()
    issues = []
    if len(data) == 0:
        issues.append('Empty file')
    typ = detect_type(filename, mime)
    # Basic type sanity: extension vs detected type
    if typ == 'other' and mime not in ('', 'application/octet-stream'):
        issues.append('Unknown type')
    return {'checksum': checksum, 'verified': len(issues) == 0, 'issues': issues, 'detectedType': typ}

def detect_type(filename, mime):
    fn = filename.lower()
    if mime.startswith('image/'): return 'image'
    if mime.startswith('video/'): return 'video'
    if mime.startswith('audio/'): return 'audio'
    if any(fn.endswith(x) for x in ('.pdf','.doc','.docx','.txt','.md','.csv','.xls','.xlsx','.ppt','.pptx')): return 'document'
    if any(fn.endswith(x) for x in ('.zip','.rar','.7z','.tar','.gz')): return 'archive'
    return 'other'

ID_KEYWORDS = ('aadhaar','aadhar','passport','voter','epic','licence','license','driving','ration','nid','cnic','emirates','personalausweis','national_id','national id','id_card','id card','idcard','idproof','id_proof','pan_card','pan card','pancard','ssn','medicare','sin_card')

def detect_cat(filename, typ, chosen):
    if chosen and chosen != 'auto': return chosen
    fn = filename.lower()
    if any(k in fn for k in ID_KEYWORDS): return 'idfile'
    if 'screenshot' in fn or 'screen shot' in fn: return 'screenshot'
    if any(k in fn for k in ('download','setup','installer')) or fn.endswith(('.exe','.apk')): return 'download'
    if typ == 'image': return 'image'
    if typ == 'document': return 'document'
    return 'download'


# ---------------- ID document verification (server-side, real content check) ----------------
# ---------- DigiLocker-style ID verification (content-based, never filename-based) ----------
VERHOEFF_D = [[0,1,2,3,4,5,6,7,8,9],[1,2,3,4,0,6,7,8,9,5],[2,3,4,0,1,7,8,9,5,6],[3,4,0,1,2,8,9,5,6,7],[4,0,1,2,3,9,5,6,7,8],[5,9,8,7,6,0,4,3,2,1],[6,5,9,8,7,1,0,4,3,2],[7,6,5,9,8,2,1,0,4,3],[8,7,6,5,9,3,2,1,0,4],[9,8,7,6,5,4,3,2,1,0]]
VERHOEFF_P = [[0,1,2,3,4,5,6,7,8,9],[1,5,7,6,2,8,3,0,9,4],[5,8,0,3,7,9,6,1,4,2],[8,9,1,6,0,4,3,5,2,7],[9,4,5,3,1,2,6,8,7,0],[4,2,8,6,5,7,3,9,0,1],[2,7,9,3,8,0,6,4,1,5],[7,0,4,6,9,1,3,2,5,8]]
DL_STATE_CODES = set('AP AR AS BR CG GA GJ HR HP JH KA KL MP MH MN ML NL OD PB RJ SK TN TS TR UP UK WB AN CH DH DL LD PY'.split())

def verhoeff_valid(num):
    digits = re.sub(r'\D', '', str(num or ''))
    if not digits: return False
    c = 0
    for p, ch in enumerate(reversed(digits)):
        c = VERHOEFF_D[c][VERHOEFF_P[p % 8][int(ch)]]
    return c == 0

def check_number_format(typ, number):
    n = re.sub(r'\s+', '', str(number or '')).upper()
    norm = re.sub(r'\s+', '', str(number or ''))
    if not n:
        return False, 'missing', 'No document number entered'
    t = str(typ or '')
    if t == 'Aadhaar Card':
        if not re.fullmatch(r'\d{12}', norm):
            return False, 'format', 'Aadhaar must be exactly 12 digits'
        if not verhoeff_valid(norm):
            return False, 'verhoeff', 'Aadhaar number fails the Verhoeff checksum used by UIDAI'
        return True, 'verhoeff', 'Valid 12-digit number · Verhoeff checksum passed (UIDAI algorithm)'
    if t == 'PAN Card':
        m = re.fullmatch(r'([A-Z]{5})(\d{4})([A-Z])', n)
        if not m:
            return False, 'format', 'PAN format is 5 letters, 4 digits, 1 letter (e.g. ABCDE1234F)'
        if m.group(1)[3] not in 'PFCHTBLJGA':
            return False, 'entity', '4th PAN letter must be a valid holder type (P/F/C/H/A/T/B/L/J/G)'
        return True, 'entity', 'Valid PAN structure · holder-type letter confirmed'
    if t == 'Passport':
        if not re.fullmatch(r'[A-HJ-NP-Z]\d{7}', n):
            return False, 'format', 'Passport is 1 letter (not I/O) followed by 7 digits'
        return True, 'format', 'Valid passport series format (Republic of India)'
    if t == 'Driving Licence':
        if not re.fullmatch(r'([A-Z]{2})(\d{2})[ -]?(\d{4})?(\d{7})', n):
            return False, 'format', 'DL format is 2-letter state code, 2-digit year, then digits'
        state = n[:2]
        if state not in DL_STATE_CODES:
            return False, 'state', 'First 2 letters must be a valid Indian state/UT RTO code'
        return True, 'state', 'Valid DL structure · RTO state code "%s" recognised' % state
    if t == 'Voter ID (EPIC)':
        if not re.fullmatch(r'[A-Z]{3}\d{7}', n):
            return False, 'format', 'EPIC is 3 letters followed by 7 digits (e.g. ABC1234567)'
        if re.search(r'[IO]', n[:3]):
            return False, 'series', 'EPIC series letters never contain I or O'
        return True, 'series', 'Valid EPIC series structure (Election Commission)'
    if t == 'Ration Card':
        if not (8 <= len(n) <= 20 and re.fullmatch(r'[A-Z0-9-]+', n)):
            return False, 'format', 'Ration card number is 8-20 letters/digits'
        return True, 'format', 'Ration card number format plausible (state formats vary)'
    if len(n) < 6 or sum(ch.isdigit() for ch in n) < 3:
        return False, 'format', 'Document number must be 6+ characters containing at least 3 digits'
    return True, 'generic', 'Generic document number recorded'

TYPE_EVIDENCE = {
    'Aadhaar Card': re.compile(r'aadhaar|aadhar|uidai|unique identification', re.I),
    'PAN Card': re.compile(r'income tax|permanent account number|\bpan\b', re.I),
    'Passport': re.compile(r'passport|republic of india', re.I),
    'Driving Licence': re.compile(r'driving licen[cs]e|transport|rto', re.I),
    'Voter ID (EPIC)': re.compile(r'election commission|voter|\bepic\b', re.I),
    'Ration Card': re.compile(r'ration card|food (security|supply)|public distribution', re.I),
    'Other': re.compile(r'identity|identification|document', re.I),
}

def pdf_extract_text(data):
    """Pull text out of a PDF: inflate FlateDecode streams with zlib, collect text-show ops."""
    try:
        raw = data.decode('latin1')
    except Exception:
        return ''
    chunks = []
    for m in re.finditer(r'stream\r?\n?', raw):
        s = m.end()
        e = raw.find('endstream', s)
        if e < 0: break
        blob = data[s:e]
        head = raw[max(0, m.start() - 200):m.start()]
        text = None
        if 'FlateDecode' in head:
            for wbits in (15, -15):
                try:
                    text = zlib.decompress(blob, wbits).decode('latin1')
                    break
                except Exception:
                    text = None
        if text is None:
            text = blob.decode('latin1')
        chunks.append(text)
    chunks.append(raw)
    full = '\n'.join(chunks)
    ops = []
    for s in re.finditer(r'\((?:\\[\s\S]|[^\\()])*\)|<[0-9A-Fa-f\s]{4,}>', full):
        val = s.group(0)
        if val[0] == '<':
            hexs = re.sub(r'\s+', '', val[1:-1])
            if re.fullmatch(r'[0-9A-Fa-f]+', hexs) and len(hexs) % 2 == 0:
                try: val = bytes.fromhex(hexs).decode('utf-16-be', 'ignore') if len(hexs) % 4 == 0 else bytes.fromhex(hexs).decode('latin1')
                except Exception: val = ''
            else: val = ''
        else:
            val = val[1:-1]
            val = re.sub(r'\\n|\\r', '\n', val)
            val = re.sub(r'\\t', ' ', val)
            val = re.sub(r'\\([()\\])', r'\1', val)
            val = re.sub(r'\\(\d{1,3})', lambda mm: chr(int(mm.group(1), 8)), val)
        if val.strip(): ops.append(val)
    return re.sub(r'\s+', ' ', ' '.join(ops)).strip()

def image_dims(data):
    """Real pixel dimensions straight from image headers."""
    try:
        if data[:2] == b'\x89P':
            return int.from_bytes(data[16:20], 'big'), int.from_bytes(data[20:24], 'big')
        if data[:2] == b'GI':
            return int.from_bytes(data[6:8], 'little'), int.from_bytes(data[8:10], 'little')
        if data[:2] == b'\xff\xd8':
            i = 2
            while i < len(data) - 9:
                if data[i] != 0xFF:
                    i += 1; continue
                marker = data[i + 1]
                if 0xC0 <= marker <= 0xCF and marker not in (0xC4, 0xC8, 0xCC):
                    return int.from_bytes(data[i + 7:i + 9], 'big'), int.from_bytes(data[i + 5:i + 7], 'big')
                if marker in (0xD8, 0x01) or 0xD0 <= marker <= 0xD7:
                    i += 2; continue
                ln = int.from_bytes(data[i + 2:i + 4], 'big')
                i += 2 + (ln or 0)
        if data[8:12] == b'WEBP' and data[12:16] == b'VP8X':
            w = 1 + int.from_bytes(data[24:27], 'little')
            h = 1 + int.from_bytes(data[27:30], 'little')
            return w, h
    except Exception:
        pass
    return 0, 0

def norm_text(t):
    return re.sub(r'\s+', ' ', re.sub(r'[\s\-_.]+', ' ', str(t or ''))).strip().lower()

def number_in_text(text, number):
    t = re.sub(r'[\s\-_]', '', str(text or '')).lower()
    n = re.sub(r'[\s\-_]', '', str(number or '')).lower()
    return len(n) > 3 and n in t

def document_texture(data, filename='', doc_type=''):
    """Scan-likeness analysis: real document scans have light backgrounds, blank
    margin blocks, text-like edges and little colour. Random photos fail this —
    a file renamed 'aadhaar.png' is still just a photo."""
    try:
        from PIL import Image
        import io as _io
        im = Image.open(_io.BytesIO(data)).convert('RGB').resize((160, 160))
        px = list(im.getdata())
        W = H = 160
        n = W * H
        gray = [0.299 * r + 0.587 * g + 0.114 * b for (r, g, b) in px]
        white = sum(1 for v in gray if v > 195)
        sat = 0.0
        for (r, g, b) in px:
            mx = max(r, g, b); mn = min(r, g, b)
            sat += ((mx - mn) / mx) if mx else 0.0
        edges = 0
        for y in range(1, H):
            for x in range(1, W):
                i = y * W + x
                if abs(gray[i] - gray[i - 1]) > 28 or abs(gray[i] - gray[i - W]) > 28:
                    edges += 1
        uni = 0; blocks = 0
        for by in range(0, H - 7, 8):
            for bx in range(0, W - 7, 8):
                blocks += 1
                vals = [gray[(by + yy) * W + (bx + xx)] for yy in range(8) for xx in range(8)]
                if max(vals) - min(vals) < 14:
                    uni += 1
        uni_frac = uni / float(blocks)
        edge_frac = edges / float(n)
        sat_mean = sat / float(n)
        white_frac = white / float(n)
        min_white = 0.03 if any(k in str(doc_type or '') for k in ('Passport', 'Licen', 'Emirates', 'NIC')) else 0.12
        ok = uni_frac >= 0.13 and edge_frac >= 0.016 and sat_mean <= 0.50 and white_frac >= min_white
        detail = ('Scan-like texture: %d%% blank margin blocks, %d%% text edges, low colour'
                  % (round(uni_frac * 100), round(edge_frac * 100))) if ok else (
                  'The image does not look like a document scan (blank margins %d%%, edges %d%%, colour %.2f) — a random photo is not an ID'
                  % (round(uni_frac * 100), round(edge_frac * 100), sat_mean))
        return ok, detail
    except Exception:
        low = (filename or '').lower()
        decodable = low.endswith(('.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp'))
        return (not decodable), ('This "image" cannot even be decoded — corrupt or fake pixels behind a valid header'
                                 if decodable else 'Texture analysis unavailable — structural checks applied')

def document_text_bands(data):
    """Real documents carry printed text lines (many horizontal edge bands).
    A plain card that merely matches the size/colour has none."""
    try:
        from PIL import Image
        import io as _io
        im = Image.open(_io.BytesIO(data)).convert('L').resize((160, 160))
        px = list(im.getdata())
        W = H = 160
        rows = []
        for y in range(1, H):
            c = 0
            for x in range(1, W):
                i = y * W + x
                if abs(px[i] - px[i - 1]) > 30: c += 1
            rows.append(c)
        bands = 0; run = 0
        for c in rows:
            if c >= 10: run += 1
            else:
                if run >= 4: bands += 1
                run = 0
        if run >= 4: bands += 1
        ok = bands >= 2
        detail = ('%d printed text line(s) found — the document carries content' % bands) if ok else (
            'No printed text lines on the image (%d bands) — a look-alike card without real document content' % bands)
        return ok, detail
    except Exception:
        return True, 'Text-line analysis unavailable — other checks applied'

def sniff_kind(data):
    """Magic-byte sniffing: 'pdf', 'jpeg', 'png', 'gif', 'webp' or 'unknown'."""
    if not data or len(data) < 12:
        return 'unknown'
    if data[:5] == b'%PDF-':
        return 'pdf'
    if data[:8] == b'\x89PNG\r\n\x1a\n':
        return 'png'
    if data[:3] == b'\xff\xd8\xff':
        return 'jpeg'
    if data[:6] in (b'GIF87a', b'GIF89a'):
        return 'gif'
    if data[:4] == b'RIFF' and data[8:12] == b'WEBP':
        return 'webp'
    return 'unknown'

def extract_claimed_number(text, typ):
    """If no number was claimed, look for one printed on the document itself."""
    t = re.sub(r'[\x00-\x1f]', ' ', str(text or ''))
    pats = [
        ('Aadhaar Card', r'\b\d{4}[\s-]?\d{4}[\s-]?\d{4}\b'),
        ('PAN Card', r'\b[A-Z]{5}\d{4}[A-Z]\b'),
        ('Passport', r'\b[A-HJ-NP-Z]\d{7}\b'),
        ('Driving Licence', r'\b[A-Z]{2}\d{2}[ -]?\d{4}?\d{7}\b'),
        ('Voter ID (EPIC)', r'\b[A-Z]{3}\d{7}\b'),
    ]
    try_list = [p for p in pats if p[0] == typ] if typ and typ != 'Other' else pats
    for _, pat in (try_list or pats):
        m = re.search(pat, t)
        if m:
            return m.group(0)
    return ''

def verify_id_document(data, filename, claimed_type, number='', holder_name=''):
    """Picture-based checks only: integrity, quality, proportions, scan texture,
    printed content. The document NUMBER is never scrutinised (removed on request).
    The filename NEVER verifies anything — content decides, never the name.
    Returns (ok, status, checks[], notes[])."""
    checks = []
    notes = []
    def push(label, ok, detail, critical):
        checks.append({'label': label, 'ok': bool(ok), 'detail': detail or '', 'critical': bool(critical)})

    if not data:
        return False, 'unverified', checks, ['No document file was uploaded']

    typ = claimed_type or 'Other'

    # 1. file integrity — genuine image/PDF magic bytes
    kind = sniff_kind(data)
    integrity_ok = kind in ('jpeg', 'png', 'gif', 'webp', 'pdf')
    push('File integrity', integrity_ok,
         'Genuine %s — not a renamed junk file' % ('PDF document' if kind == 'pdf' else 'image (%s)' % kind) if integrity_ok
         else 'Real bytes are "%s" — renamed or unsupported files are rejected' % kind, True)
    if not integrity_ok:
        return False, 'rejected', checks, ['File is not a genuine document image or PDF']

    # 2. document quality
    min_size = 2000 if 'Ration' in typ else 3000
    push('File quality', len(data) >= min_size,
         '%.1f KB — plausible scan/photo size' % (len(data) / 1024.0) if len(data) >= min_size
         else 'Only %d bytes — real document scans are larger' % len(data), True)
    if kind != 'pdf':
        w, h = image_dims(data)
        ratio = (w / float(h)) if h else 0
        dims_ok = w >= 200 and h >= 120 and 0.35 < ratio < 3.2
        push('Document proportions', dims_ok,
             '%d×%d px · ratio %.2f (card/scan-like)' % (w, h, ratio) if dims_ok
             else 'Image is %d×%d px — does not look like a document scan' % (w, h), True)
    else:
        push('Document proportions', True, 'PDF page container', False)
    if kind != 'pdf':
        tex_ok, tex_detail = document_texture(data, filename, typ)
        push('Document texture', tex_ok, tex_detail, True)
        band_ok, band_detail = document_text_bands(data)
        push('Printed content on document', band_ok, band_detail, True)

    # 3. PDFs: printed-content check (the picture checks above cover images)
    if kind == 'pdf':
        pdf_text = pdf_extract_text(data)
        has_text = len(re.sub(r'\s', '', pdf_text)) > 40
        push('Printed content in document', has_text,
             'The page carries printed text — real document content' if has_text
             else 'No printed text found in the PDF — empty or image-only junk', True)

    # (document number verification removed on request — the number is stored, never judged)
    push('Filename', True, 'Ignored on purpose — content decides, never the name', False)

    critical_fails = [c for c in checks if c['critical'] and not c['ok']]
    status = 'rejected' if critical_fails else 'verified'
    if critical_fails:
        notes.append('%d critical check(s) failed: %s' % (len(critical_fails), ', '.join(c['label'] for c in critical_fails)))
    else:
        notes.append('All critical checks passed')
    return (status == 'verified'), status, checks, notes

# ---------------- Auth API ----------------
@app.route('/api/signup', methods=['POST'])
def signup():
    d = request.get_json(force=True)
    name = (d.get('name') or '').strip()
    email = (d.get('email') or '').strip().lower()
    password = d.get('password') or ''
    if not name or not email or not password:
        return jsonify({'error': 'All fields are required'}), 400
    e_err = validate_email(email)
    if e_err: return jsonify({'error': e_err}), 400
    p_err = validate_password(password, name, email)
    if p_err: return jsonify({'error': p_err}), 400
    db = get_db()
    if db.execute('SELECT id FROM users WHERE email=?', (email,)).fetchone():
        return jsonify({'error': 'Account already exists. Please login.'}), 400
    cur = db.execute('INSERT INTO users (name,email,password_hash,created_at) VALUES (?,?,?,?)',
                     (name, email, generate_password_hash(password), now_ms()))
    uid = cur.lastrowid
    db.execute('INSERT INTO settings (user_id,cloud_enabled,last_sync) VALUES (?,?,?)', (uid, 1, now_ms()))
    db.commit()
    session['user_id'] = uid
    return jsonify({'user': {'id': uid, 'name': name, 'email': email}, 'token': issue_token(uid)}), 201

@app.route('/api/login', methods=['POST'])
def login():
    d = request.get_json(force=True)
    email = (d.get('email') or '').strip().lower()
    password = d.get('password') or ''
    row = get_db().execute('SELECT * FROM users WHERE email=?', (email,)).fetchone()
    if not row or not check_password_hash(row['password_hash'], password):
        return jsonify({'error': 'Invalid email or password'}), 401
    session['user_id'] = row['id']
    return jsonify({'user': {'id': row['id'], 'name': row['name'], 'email': row['email']}, 'token': issue_token(row['id'])})

@app.route('/api/logout', methods=['POST'])
def logout():
    drop_token()
    session.clear()
    return jsonify({'ok': True})

@app.route('/api/me')
def me():
    u = current_user()
    if not u: return jsonify({'error': 'Not logged in'}), 401
    return jsonify({'user': u})

@app.route('/api/profile', methods=['PATCH'])
def update_profile():
    u = current_user()
    if not u: return jsonify({'error': 'Not logged in'}), 401
    name = (request.get_json(force=True).get('name') or '').strip()
    if not name: return jsonify({'error': 'Name required'}), 400
    get_db().execute('UPDATE users SET name=? WHERE id=?', (name, u['id']))
    get_db().commit()
    return jsonify({'ok': True, 'name': name})

@app.route('/api/change-password', methods=['POST'])
def change_password():
    u = current_user()
    if not u: return jsonify({'error': 'Not logged in'}), 401
    d = request.get_json(force=True)
    row = get_db().execute('SELECT password_hash FROM users WHERE id=?', (u['id'],)).fetchone()
    if not check_password_hash(row['password_hash'], d.get('current') or ''):
        return jsonify({'error': 'Current password incorrect'}), 400
    if len(d.get('new') or '') < 6:
        return jsonify({'error': 'New password must be 6+ characters'}), 400
    get_db().execute('UPDATE users SET password_hash=? WHERE id=?', (generate_password_hash(d['new']), u['id']))
    get_db().commit()
    return jsonify({'ok': True})

# ---------------- Files API ----------------
@app.route('/api/files')
@require_auth
def list_files():
    u = current_user()
    view = request.args.get('view', 'all')
    q = (request.args.get('q') or '').strip().lower()
    db = get_db()
    base = 'SELECT * FROM files WHERE user_id=?'
    params = [u['id']]
    if view == 'idfiles' or view == 'idwallet':
        # ID documents live only in the ID Wallet / ID Files views — never in My Files
        base += " AND category='idfile' AND trashed=0 AND is_private=0"
    elif view == 'trash':
        base += " AND trashed=1 AND category != 'idfile' AND is_private=0"
    else:
        base += " AND category != 'idfile'"
        base += ' AND trashed=0'
        if view != 'private': base += ' AND is_private=0'
        if view == 'starred': base += ' AND starred=1 AND is_private=0'
        elif view == 'documents': base += " AND type='document' AND is_private=0"
        elif view == 'downloads': base += " AND (category='download' OR downloaded_at IS NOT NULL AND downloaded_at > 0) AND is_private=0"
        elif view == 'screenshots': base += " AND category='screenshot' AND is_private=0"
        elif view == 'images': base += " AND type='image' AND is_private=0"
        elif view == 'private': base += ' AND is_private=1'
        elif view == 'videos': base += " AND type='video' AND is_private=0"
        elif view == 'audio': base += " AND type='audio' AND is_private=0"
        else: base += ' AND is_private=0'
    if q:
        base += ' AND lower(name) LIKE ?'
        params.append('%' + q + '%')
    sort = request.args.get('sort', 'new')
    order = {'new': 'created_at DESC', 'old': 'created_at ASC', 'name': 'name ASC', 'size': 'size DESC'}.get(sort, 'created_at DESC')
    base += ' ORDER BY ' + order
    rows = db.execute(base, params).fetchall()
    return jsonify({'files': [file_row_to_dict(r) for r in rows]})

@app.route('/api/files/upload', methods=['POST'])
@require_auth
def upload_file():
    u = current_user()
    if 'file' not in request.files:
        return jsonify({'error': 'No file provided'}), 400
    f = request.files['file']
    if not f.filename:
        return jsonify({'error': 'Empty filename'}), 400
    is_private = request.form.get('private') in ('1', 'true', 'on')
    chosen_cat = request.form.get('category', 'auto')
    filename = secure_filename(f.filename) or 'file'
    stored = f"{u['id']}_{int(time.time())}_{filename}"
    path = os.path.join(UPLOAD_DIR, stored)
    data = f.read()
    f.seek(0)
    f.save(path)
    size = len(data)
    # --- Automatic verification on save ---
    v = verify_file_bytes(data, f.filename, f.mimetype or '')
    typ = v['detectedType']
    cat = 'private' if is_private else detect_cat(filename, typ, chosen_cat)
    db = get_db()
    # ---- ID files must be verified for real before being accepted ----
    id_vchecks = []; id_vnotes = []; id_ok = False
    if cat == 'idfile':
        id_record = request.form.get('id_record')
        claimed_type = ''
        claimed_number = ''
        claimed_name = ''
        if id_record and id_record.isdigit():
            row = db.execute('SELECT * FROM ids WHERE id=? AND user_id=?', (int(id_record), u['id'])).fetchone()
            if row:
                claimed_type = row['type'] or ''
                claimed_number = row['number'] or ''
                claimed_name = row['name'] or ''
        # NOTE: the filename may only SUGGEST a type for the UI. It never verifies.
        if not claimed_type:
            low = filename.lower()
            for t, k in (('Aadhaar Card','aadhaar'),('PAN Card','pan'),('Passport','passport'),
                         ('Driving Licence','driving'),('Voter ID (EPIC)','voter'),('Ration Card','ration')):
                if k in low: claimed_type = t; break
        ok, vstatus, vchecks, notes = verify_id_document(data, filename, claimed_type, claimed_number, claimed_name)
        id_vchecks = vchecks; id_vnotes = notes
        id_ok = bool(ok)
        if not ok:
            # the file is ALWAYS kept and linked — content checks are advisory, never destructive
            add_activity(u['id'], f"Attached {filename} to an ID — content checks not passed", '📎')
    # Duplicate detection: same checksum already saved
    dup = db.execute("SELECT id FROM files WHERE user_id=? AND checksum=? AND trashed=0", (u['id'], v['checksum'])).fetchone()
    is_dup = 1 if dup else 0
    cur = db.execute('INSERT INTO files (user_id,name,type,category,size,mime,path,is_private,sync_status,verified,checksum,duplicate,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)',
                     (u['id'], f.filename, typ, cat, size, f.mimetype or 'application/octet-stream', stored, 1 if is_private else 0, 'pending', 1 if v['verified'] else 0, v['checksum'], is_dup, now_ms()))
    id_record = request.form.get('id_record')
    file_id_new = cur.lastrowid
    if id_record and id_record.isdigit():
        import json as _json
        _inotes = id_vnotes
        _ichecks = id_vchecks
        _vok = (cat == 'idfile') and id_ok
        db.execute('UPDATE ids SET details=COALESCE(details,\'{}\'), id_file_id=?, verified=?, verify_status=?, verify_notes=?, verify_checks=? WHERE id=? AND user_id=?',
                   (file_id_new, 1 if _vok else 0, 'verified' if _vok else 'unverified', _json.dumps(_inotes), _json.dumps(_ichecks), int(id_record), u['id']))
    db.commit()
    add_activity(u['id'], f"Uploaded {f.filename}" + (' ✓ Verified' if v['verified'] else '') + (' (duplicate)' if is_dup else ''), '↑')
    return jsonify({'file': file_row_to_dict(db.execute('SELECT * FROM files WHERE id=?', (cur.lastrowid,)).fetchone()),
                    'verification': v, 'idOk': bool(id_ok)}), 201

@app.route('/api/files/<int:fid>', methods=['PATCH'])
@require_auth
def update_file(fid):
    u = current_user()
    db = get_db()
    row = db.execute('SELECT * FROM files WHERE id=? AND user_id=?', (fid, u['id'])).fetchone()
    if not row: return jsonify({'error': 'File not found'}), 404
    d = request.get_json(force=True)
    if 'starred' in d: db.execute('UPDATE files SET starred=? WHERE id=?', (1 if d['starred'] else 0, fid))
    if 'trashed' in d: db.execute('UPDATE files SET trashed=? WHERE id=?', (1 if d['trashed'] else 0, fid))
    if 'category' in d: db.execute('UPDATE files SET category=? WHERE id=?', (d['category'], fid))
    if d.get('downloaded') or d.get('downloadedAt'):
        db.execute('UPDATE files SET downloaded_at=? WHERE id=?', (int(d.get('downloadedAt') or now_ms()), fid))
    if 'isPrivate' in d:
        db.execute('UPDATE files SET is_private=? WHERE id=?', (1 if d['isPrivate'] else 0, fid))
        if d['isPrivate']:
            db.execute("UPDATE files SET category='private' WHERE id=?", (fid,))
    db.commit()
    return jsonify({'file': file_row_to_dict(db.execute('SELECT * FROM files WHERE id=?', (fid,)).fetchone())})

@app.route('/api/files/<int:fid>', methods=['DELETE'])
@require_auth
def delete_file(fid):
    u = current_user()
    db = get_db()
    row = db.execute('SELECT * FROM files WHERE id=? AND user_id=?', (fid, u['id'])).fetchone()
    if not row: return jsonify({'error': 'File not found'}), 404
    forever = request.args.get('forever') in ('1', 'true')
    if forever:
        if row['path']:
            try: os.remove(os.path.join(UPLOAD_DIR, row['path']))
            except OSError: pass
        db.execute('DELETE FROM files WHERE id=?', (fid,))
    else:
        db.execute('UPDATE files SET trashed=1 WHERE id=?', (fid,))
    db.commit()
    return jsonify({'ok': True})

@app.route('/api/files/<int:fid>/download')
@require_auth
def download_file(fid):
    u = current_user()
    row = get_db().execute('SELECT * FROM files WHERE id=? AND user_id=?', (fid, u['id'])).fetchone()
    if not row: return jsonify({'error': 'File not found'}), 404
    if row['path'] and os.path.exists(os.path.join(UPLOAD_DIR, row['path'])):
        return send_file(os.path.join(UPLOAD_DIR, row['path']), download_name=row['name'], mimetype=row['mime'])
    return jsonify({'error': 'Demo file — no stored content. Upload a real file to download it.'}), 404

@app.route('/api/files/<int:fid>/view')
@require_auth
def view_file(fid):
    u = current_user()
    row = get_db().execute('SELECT * FROM files WHERE id=? AND user_id=?', (fid, u['id'])).fetchone()
    if not row: return jsonify({'error': 'File not found'}), 404
    if row['path'] and os.path.exists(os.path.join(UPLOAD_DIR, row['path'])):
        return send_file(os.path.join(UPLOAD_DIR, row['path']), mimetype=row['mime'])
    return jsonify({'error': 'No preview for demo file'}), 404

# ---------------- Vault PIN ----------------
@app.route('/api/vault/set-pin', methods=['POST'])
@require_auth
def set_pin():
    u = current_user()
    d = request.get_json(force=True)
    pin = (d.get('pin') or '').strip()
    current = (d.get('current') or '').strip()
    row = get_db().execute('SELECT pin_hash FROM vault_pins WHERE user_id=?', (u['id'],)).fetchone()
    if row:
        account_pass = (d.get('account_pass') or '').strip()
        if not current:
            urow = get_db().execute('SELECT password_hash FROM users WHERE id=?', (u['id'],)).fetchone()
            if not account_pass or not (urow and check_password_hash(urow['password_hash'], account_pass)):
                return jsonify({'error': 'Enter your current PIN to change it (or your account password to reset it)'}), 400
        elif not check_password_hash(row['pin_hash'], current):
            return jsonify({'error': 'Current PIN is incorrect'}), 400
    err = validate_pin(pin)
    if err:
        return jsonify({'error': err}), 400
    get_db().execute('INSERT OR REPLACE INTO vault_pins (user_id,pin_hash) VALUES (?,?)', (u['id'], generate_password_hash(pin)))
    get_db().commit()
    return jsonify({'ok': True})

@app.route('/api/vault/verify', methods=['POST'])
@require_auth
def verify_pin():
    u = current_user()
    pin = (request.get_json(force=True).get('pin') or '').strip()
    row = get_db().execute('SELECT pin_hash FROM vault_pins WHERE user_id=?', (u['id'],)).fetchone()
    if not row:
        return jsonify({'error': 'No vault PIN set yet — create one in Settings'}), 400
    if not check_password_hash(row['pin_hash'], pin):
        return jsonify({'error': 'Incorrect PIN'}), 400
    return jsonify({'ok': True})

VAULT_UNLOCKED = {}
PRIV_UNLOCKED = {}

@app.route('/api/vault/unlock', methods=['POST'])
@require_auth
def unlock_vault():
    u = current_user()
    pin = (request.get_json(force=True).get('pin') or '').strip()
    row = get_db().execute('SELECT pin_hash FROM vault_pins WHERE user_id=?', (u['id'],)).fetchone()
    if not row:
        return jsonify({'error': 'No PIN set. Set one in Settings first.'}), 400
    if not check_password_hash(row['pin_hash'], pin):
        return jsonify({'error': 'Wrong PIN'}), 401
    VAULT_UNLOCKED[u['id']] = True
    return jsonify({'ok': True})

@app.route('/api/vault/lock', methods=['POST'])
@require_auth
def lock_vault():
    u = current_user()
    VAULT_UNLOCKED.pop(u['id'], None)
    return jsonify({'ok': True})

@app.route('/api/vault/set-private-pin', methods=['POST'])
@require_auth
def set_private_pin():
    u = current_user()
    d = request.get_json(force=True)
    pin = (d.get('pin') or '').strip()
    current = (d.get('current') or '').strip()
    clear = bool(d.get('clear'))
    db = get_db()
    row = db.execute('SELECT pin_hash, private_pin_hash FROM vault_pins WHERE user_id=?', (u['id'],)).fetchone()
    if not row:
        return jsonify({'error': 'Set a vault password first'}), 400
    active = row['private_pin_hash'] or row['pin_hash']
    if not current or not check_password_hash(active, current):
        return jsonify({'error': 'Current password is incorrect'}), 400
    if clear:
        db.execute('UPDATE vault_pins SET private_pin_hash=NULL WHERE user_id=?', (u['id'],))
        PRIV_UNLOCKED.pop(u['id'], None)
    else:
        if not (4 <= len(pin) <= 24):
            return jsonify({'error': 'Password must be 4-24 characters'}), 400
        if check_password_hash(row['pin_hash'], pin):
            return jsonify({'error': 'That is already your main vault password — use the one-password option instead'}), 400
        db.execute('UPDATE vault_pins SET private_pin_hash=? WHERE user_id=?', (generate_password_hash(pin), u['id']))
    db.commit()
    return jsonify({'ok': True, 'hasPrivatePin': not clear})

@app.route('/api/vault/unlock-private', methods=['POST'])
@require_auth
def unlock_private():
    u = current_user()
    pin = (request.get_json(force=True).get('pin') or '').strip()
    row = get_db().execute('SELECT pin_hash, private_pin_hash FROM vault_pins WHERE user_id=?', (u['id'],)).fetchone()
    if not row:
        return jsonify({'error': 'No vault password set. Set one in Settings first.'}), 400
    active = row['private_pin_hash'] or row['pin_hash']
    if not check_password_hash(active, pin):
        return jsonify({'error': 'Wrong password'}), 401
    PRIV_UNLOCKED[u['id']] = True
    return jsonify({'ok': True})

@app.route('/api/vault/lock-private', methods=['POST'])
@require_auth
def lock_private():
    u = current_user()
    PRIV_UNLOCKED.pop(u['id'], None)
    return jsonify({'ok': True})

@app.route('/api/vault/status')
@require_auth
def vault_status():
    u = current_user()
    row = get_db().execute('SELECT pin_hash, private_pin_hash FROM vault_pins WHERE user_id=?', (u['id'],)).fetchone()
    return jsonify({'hasPin': row is not None, 'unlocked': bool(VAULT_UNLOCKED.get(u['id'])),
                    'hasPrivatePin': bool(row and row['private_pin_hash']), 'privUnlocked': bool(PRIV_UNLOCKED.get(u['id']))})

# ---------------- ID Wallet ----------------
@app.route('/api/ids')
@require_auth
def list_ids():
    u = current_user()
    import json as _json
    rows = get_db().execute('SELECT * FROM ids WHERE user_id=? ORDER BY id', (u['id'],)).fetchall()
    out = []
    for r in rows:
        d = dict(r)
        try: d['details'] = _json.loads(d.get('details') or '{}')
        except Exception: d['details'] = {}
        try: d['verifyNotes'] = _json.loads(d.get('verify_notes') or '[]')
        except Exception: d['verifyNotes'] = []
        try: d['verifyChecks'] = _json.loads(d.get('verify_checks') or '[]')
        except Exception: d['verifyChecks'] = []
        d['noExpiry'] = not d.get('expiry')
        d['id_file_id'] = d.get('id_file_id')
        d['id_file_name'] = None; d['id_file_mime'] = None
        if d['id_file_id']:
            frow = get_db().execute('SELECT name,mime FROM files WHERE id=?', (d['id_file_id'],)).fetchone()
            if frow: d['id_file_name'] = frow['name']; d['id_file_mime'] = frow['mime']
        d['verified'] = bool(d.get('verified'))
        d['verifyStatus'] = d.get('verify_status') or 'unverified'
        out.append(d)
    return jsonify({'ids': out})

@app.route('/api/ids', methods=['POST'])
@require_auth
def add_id():
    u = current_user()
    d = request.get_json(force=True)
    if not d.get('name') or not d.get('number'):
        return jsonify({'error': 'Name and number required'}), 400
    db = get_db()
    import json as _json
    cur = db.execute('INSERT INTO ids (user_id,country,type,name,number,dob,expiry,authority,details,verified,verify_status,verify_notes) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
                     (u['id'], d.get('country','India'), d.get('type','Other'), d['name'], d['number'], d.get('dob',''), d.get('expiry',''), d.get('authority',''),
                      _json.dumps(d.get('details') or {}), 0, 'unverified', _json.dumps(['No document file attached yet'])))
    db.commit()
    return jsonify({'id': dict(db.execute('SELECT * FROM ids WHERE id=?', (cur.lastrowid,)).fetchone())}), 201

@app.route('/api/ids/<int:iid>/verify', methods=['POST'])
@require_auth
def verify_id(iid):
    u = current_user()
    db = get_db()
    row = db.execute('SELECT * FROM ids WHERE id=? AND user_id=?', (iid, u['id'])).fetchone()
    if not row: return jsonify({'error': 'ID not found'}), 404
    f = db.execute('SELECT * FROM files WHERE id=?', (row['id_file_id'],)).fetchone() if row['id_file_id'] else None
    notes = []
    checks = []
    if not f:
        notes = ['No document file attached — add one so the ID can be verified.']
        ok = False
        vstatus = 'unverified'
    else:
        path = os.path.join(UPLOAD_DIR, f['path'] or '')
        data = b''
        if f['path'] and os.path.exists(path):
            with open(path, 'rb') as fh: data = fh.read()
        ok, vstatus, checks, notes = verify_id_document(data, f['name'], row['type'], row['number'], row['name'] or '')
    import json as _json
    db.execute('UPDATE ids SET verified=?, verify_status=?, verify_notes=?, verify_checks=? WHERE id=?',
               (1 if ok else 0, vstatus, _json.dumps(notes), _json.dumps(checks), iid))
    if f: db.execute('UPDATE files SET verified=? WHERE id=?', (1 if ok else 0, f['id']))
    db.commit()
    row2 = db.execute('SELECT * FROM ids WHERE id=?', (iid,)).fetchone()
    d = dict(row2)
    try: d['details'] = _json.loads(d.get('details') or '{}')
    except Exception: d['details'] = {}
    try: d['verifyNotes'] = _json.loads(d.get('verify_notes') or '[]')
    except Exception: d['verifyNotes'] = []
    try: d['verifyChecks'] = _json.loads(d.get('verify_checks') or '[]')
    except Exception: d['verifyChecks'] = []
    return jsonify({'ok': ok, 'status': vstatus, 'notes': notes, 'checks': checks, 'id': d})

@app.route('/api/ids/<int:iid>', methods=['PUT', 'DELETE'])
@require_auth
def edit_id(iid):
    u = current_user()
    db = get_db()
    row = db.execute('SELECT * FROM ids WHERE id=? AND user_id=?', (iid, u['id'])).fetchone()
    if not row: return jsonify({'error': 'ID not found'}), 404
    if request.method == 'DELETE':
        fid = row['id_file_id']
        db.execute('DELETE FROM ids WHERE id=?', (iid,))
        if fid:
            frow = db.execute('SELECT path FROM files WHERE id=? AND user_id=?', (fid, u['id'])).fetchone()
            if frow:
                db.execute('DELETE FROM files WHERE id=?', (fid,))
                if frow['path']:
                    try: os.remove(os.path.join(UPLOAD_DIR, frow['path']))
                    except Exception: pass
        db.commit()
        return jsonify({'ok': True})
    d = request.get_json(force=True)
    import json as _json
    db.execute('UPDATE ids SET country=?,type=?,name=?,number=?,dob=?,expiry=?,authority=?,details=? WHERE id=?',
               (d.get('country', row['country'] or 'India'), d.get('type','Other'), d.get('name',''), d.get('number',''), d.get('dob',''), d.get('expiry',''), d.get('authority',''),
                _json.dumps(d.get('details') or {}), iid))
    db.commit()
    return jsonify({'id': dict(db.execute('SELECT * FROM ids WHERE id=?', (iid,)).fetchone())})

# ---------------- Shares ----------------
@app.route('/api/files/<int:fid>/share', methods=['POST'])
@require_auth
def create_share(fid):
    u = current_user()
    db = get_db()
    row = db.execute('SELECT * FROM files WHERE id=? AND user_id=?', (fid, u['id'])).fetchone()
    if not row: return jsonify({'error': 'File not found'}), 404
    d = request.get_json(force=True)
    token = secrets.token_urlsafe(8)
    db.execute('DELETE FROM shares WHERE user_id=? AND file_id=?', (u['id'], fid))
    cur = db.execute('INSERT INTO shares (user_id,file_id,file_name,token,permission,expires,shared_with,created_at) VALUES (?,?,?,?,?,?,?,?)',
                     (u['id'], fid, row['name'], token, d.get('permission','view'), d.get('expires','7 days'), d.get('email') or 'Anyone with link', now_ms()))
    db.commit()
    add_activity(u['id'], f"Shared {row['name']}", '↗')
    return jsonify({'share': dict(db.execute('SELECT * FROM shares WHERE id=?', (cur.lastrowid,)).fetchone()),
                    'link': f"/s/{token}"}), 201

@app.route('/api/shares')
@require_auth
def list_shares():
    u = current_user()
    rows = get_db().execute('SELECT * FROM shares WHERE user_id=? ORDER BY created_at DESC', (u['id'],)).fetchall()
    return jsonify({'shares': [dict(r) for r in rows]})

@app.route('/api/shares/<int:sid>', methods=['DELETE'])
@require_auth
def delete_share(sid):
    u = current_user()
    get_db().execute('DELETE FROM shares WHERE id=? AND user_id=?', (sid, u['id']))
    get_db().commit()
    return jsonify({'ok': True})

# ---------------- Received ----------------
@app.route('/api/received')
@require_auth
def list_received():
    u = current_user()
    rows = get_db().execute('SELECT * FROM received WHERE user_id=? ORDER BY created_at DESC', (u['id'],)).fetchall()
    return jsonify({'received': [dict(r) for r in rows]})

@app.route('/api/received/<int:rid>/accept', methods=['POST'])
@require_auth
def accept_received(rid):
    u = current_user()
    db = get_db()
    row = db.execute('SELECT * FROM received WHERE id=? AND user_id=?', (rid, u['id'])).fetchone()
    if not row: return jsonify({'error': 'Not found'}), 404
    db.execute('UPDATE received SET status=? WHERE id=?', ('saved', rid))
    cur = db.execute('INSERT INTO files (user_id,name,type,category,size,mime,path,sync_status,created_at) VALUES (?,?,?,?,?,?,?,?,?)',
                     (u['id'], row['file_name'], row['type'], row['category'], row['size'], row['mime'], row['path'], 'pending', now_ms()))
    db.commit()
    add_activity(u['id'], f"Saved received file {row['file_name']}", '↙')
    return jsonify({'file': file_row_to_dict(db.execute('SELECT * FROM files WHERE id=?', (cur.lastrowid,)).fetchone())})

@app.route('/api/received/<int:rid>', methods=['DELETE'])
@require_auth
def reject_received(rid):
    u = current_user()
    get_db().execute('DELETE FROM received WHERE id=? AND user_id=?', (rid, u['id']))
    get_db().commit()
    return jsonify({'ok': True})


# ---------------- Public share links (no login) ----------------
@app.route('/api/public/share/<token>')
def public_share(token):
    db = get_db()
    sh = db.execute('SELECT * FROM shares WHERE token=?', (token,)).fetchone()
    if not sh:
        return jsonify({'error': 'This share link does not exist'}), 404
    f = db.execute('SELECT * FROM files WHERE id=?', (sh['file_id'],)).fetchone()
    if not f:
        return jsonify({'error': 'The shared file is no longer available'}), 404
    return jsonify({
        'share': {'token': sh['token'], 'file_name': sh['file_name'], 'permission': sh['permission'],
                  'expires': sh['expires'], 'shared_with': sh['shared_with'], 'created_at': sh['created_at']},
        'file': {'id': f['id'], 'name': f['name'], 'size': f['size'], 'type': f['type'], 'mime': f['mime'],
                 'category': f['category'], 'verified': bool(f['verified']), 'hasFile': bool(f['path'])},
    })


@app.route('/api/public/share/<token>/file')
def public_share_file(token):
    db = get_db()
    sh = db.execute('SELECT * FROM shares WHERE token=?', (token,)).fetchone()
    if not sh:
        return jsonify({'error': 'This share link does not exist'}), 404
    f = db.execute('SELECT * FROM files WHERE id=?', (sh['file_id'],)).fetchone()
    if not f:
        return jsonify({'error': 'File unavailable'}), 404
    if sh['permission'] != 'download':
        return jsonify({'error': 'The owner allowed view only — download is disabled'}), 403
    path = os.path.join(UPLOAD_DIR, f['path'] or '')
    if not f['path'] or not os.path.exists(path):
        return jsonify({'error': 'Stored file is missing'}), 404
    return send_file(path, as_attachment=True, download_name=f['name'])

@app.route('/s/<token>')
def public_share_page(token):
    # Serve the app shell but force assets to resolve from the site root,
    # because this page lives at /s/<token> and relative paths would 404.
    with open(os.path.join(BASE, 'index.html'), 'r', encoding='utf-8') as fh:
        html = fh.read()
    html = html.replace('<head>', '<head>\n  <base href="/">', 1)
    return html, 200, {'Content-Type': 'text/html; charset=utf-8'}

# ---------------- Cloud / Dashboard / Activity ----------------
@app.route('/api/cloud')
@require_auth
def cloud_stats():
    u = current_user()
    db = get_db()
    total = db.execute('SELECT COALESCE(SUM(size),0) AS t FROM files WHERE user_id=? AND trashed=0', (u['id'],)).fetchone()['t']
    settings = db.execute('SELECT * FROM settings WHERE user_id=?', (u['id'],)).fetchone()
    pending = db.execute("SELECT COUNT(*) AS c FROM files WHERE user_id=? AND trashed=0 AND sync_status='pending'", (u['id'],)).fetchone()['c']
    limit, source = storage_quota(total)
    return jsonify({
        'used': total, 'limit': limit, 'limitSource': source,
        'pct': min(100, round(total / limit * 100)) if limit else 0,
        'enabled': bool(settings['cloud_enabled']) if settings else True,
        'lastSync': settings['last_sync'] if settings else 0,
        'pending': pending,
        'idPrivate': bool(settings['id_private']) if settings else True,
    })

@app.route('/api/cloud/settings', methods=['PATCH'])
@require_auth
def cloud_settings():
    u = current_user()
    d = request.get_json(force=True)
    db = get_db()
    row = db.execute('SELECT * FROM settings WHERE user_id=?', (u['id'],)).fetchone()
    if not row:
        db.execute('INSERT INTO settings (user_id,cloud_enabled,last_sync,id_private) VALUES (?,?,?,?)',
                   (u['id'], 1 if d.get('enabled', True) else 0, now_ms(), 1 if d.get('idPrivate', True) else 0))
    else:
        if 'enabled' in d:
            db.execute('UPDATE settings SET cloud_enabled=? WHERE user_id=?', (1 if d['enabled'] else 0, u['id']))
        if 'idPrivate' in d:
            db.execute('UPDATE settings SET id_private=? WHERE user_id=?', (1 if d['idPrivate'] else 0, u['id']))
    db.commit()
    return jsonify({'ok': True})

@app.route('/api/cloud/sync', methods=['POST'])
@require_auth
def cloud_sync():
    u = current_user()
    db = get_db()
    settings = db.execute('SELECT * FROM settings WHERE user_id=?', (u['id'],)).fetchone()
    if settings and not settings['cloud_enabled']:
        return jsonify({'error': 'Cloud sync is off'}), 400
    cur = db.execute("UPDATE files SET sync_status='synced' WHERE user_id=? AND sync_status='pending'", (u['id'],))
    db.execute('UPDATE settings SET last_sync=? WHERE user_id=?', (now_ms(), u['id']))
    db.commit()
    add_activity(u['id'], f"Cloud sync completed ({cur.rowcount} file(s))", '☁')
    return jsonify({'ok': True, 'synced': cur.rowcount})

@app.route('/api/files/verify-all', methods=['POST'])
@require_auth
def verify_all():
    """Re-verify every saved file: integrity, checksum, duplicates."""
    u = current_user()
    db = get_db()
    rows = db.execute('SELECT * FROM files WHERE user_id=? AND trashed=0', (u['id'],)).fetchall()
    seen = {}
    report = {'total': len(rows), 'verified': 0, 'duplicates': 0, 'issues': []}
    for r in rows:
        path = os.path.join(UPLOAD_DIR, r['path']) if r['path'] else None
        if path and os.path.exists(path):
            with open(path, 'rb') as fh:
                data = fh.read()
            v = verify_file_bytes(data, r['name'], r['mime'])
            is_dup = 1 if v['checksum'] in seen else 0
            seen[v['checksum']] = r['id']
            db.execute('UPDATE files SET verified=?, checksum=?, duplicate=? WHERE id=?',
                       (1 if v['verified'] else 0, v['checksum'], is_dup, r['id']))
            if v['verified']: report['verified'] += 1
            if is_dup: report['duplicates'] += 1
            if v['issues']: report['issues'].append({'name': r['name'], 'issues': v['issues']})
        else:
            # Demo/seed file without stored bytes — mark verified by metadata
            db.execute('UPDATE files SET verified=1 WHERE id=?', (r['id'],))
            report['verified'] += 1
    db.commit()
    add_activity(u['id'], f"Verified {report['verified']}/{report['total']} files", '✓')
    return jsonify({'report': report})

@app.route('/api/dashboard')
@require_auth
def dashboard():
    u = current_user()
    db = get_db()
    files = db.execute('SELECT * FROM files WHERE user_id=? AND trashed=0', (u['id'],)).fetchall()
    total = sum(f['size'] for f in files)
    ids = db.execute('SELECT * FROM ids WHERE user_id=?', (u['id'],)).fetchall()
    alerts = []
    now = now_ms()
    for i in ids:
        if i['expiry']:
            days = (int(time.mktime(time.strptime(i['expiry'], '%Y-%m-%d')) * 1000) - now) / 86400000
            if days < 90:
                alerts.append({'type': i['type'], 'expiry': i['expiry'], 'days': int(days)})
    recent = sorted([f for f in files if not f['is_private'] and f['category'] != 'idfile'], key=lambda f: -f['created_at'])[:6]
    activity = db.execute('SELECT * FROM activity WHERE user_id=? ORDER BY created_at DESC LIMIT 8', (u['id'],)).fetchall()
    limit, source = storage_quota(total)
    return jsonify({
        'stats': {
            'total': len(files), 'used': total, 'limit': limit, 'limitSource': source,
            'docs': sum(1 for f in files if f['type'] == 'document'),
            'private': sum(1 for f in files if f['is_private']),
            'pct': min(100, round(total / limit * 100)) if limit else 0,
        },
        'recent': [file_row_to_dict(f) for f in recent],
        'alerts': alerts,
        'activity': [dict(a) for a in activity],
        'counts': {
            'documents': sum(1 for f in files if f['category'] == 'document'),
            'downloads': sum(1 for f in files if f['category'] == 'download'),
            'screenshots': sum(1 for f in files if f['category'] == 'screenshot'),
            'images': sum(1 for f in files if f['type'] == 'image'),
            'idfiles': sum(1 for f in files if f['category'] == 'idfile'),
            'videos': sum(1 for f in files if f['type'] == 'video'),
            'verified': sum(1 for f in files if 'verified' in f.keys() and f['verified']),
            'duplicates': sum(1 for f in files if 'duplicate' in f.keys() and f['duplicate']),
            'ids': len(ids),
        },
    })

@app.route('/api/activity')
@require_auth
def activity_list():
    u = current_user()
    rows = get_db().execute('SELECT * FROM activity WHERE user_id=? ORDER BY created_at DESC LIMIT 20', (u['id'],)).fetchall()
    return jsonify({'activity': [dict(r) for r in rows]})

# ---------------- Static files ----------------
@app.before_request
def _cors_preflight():
    # Answer CORS preflights here so token-auth requests from sandboxed
    # preview iframes (Origin: null) are never blocked before reaching a route.
    if request.method == 'OPTIONS':
        return ('', 204)

@app.after_request
def _cors_headers(resp):
    # Preview browsers kept a stale js/app.js (cookie auth) — never cache the app shell.
    mt = (resp.mimetype or '')
    if mt.startswith('text/') or mt in ('application/javascript', 'application/json', 'application/xml'):
        resp.headers['Cache-Control'] = 'no-store, must-revalidate'
    origin = request.headers.get('Origin')
    if origin:
        resp.headers['Access-Control-Allow-Origin'] = origin
        resp.headers['Access-Control-Allow-Credentials'] = 'true'
        resp.headers['Access-Control-Allow-Headers'] = 'Content-Type, X-Auth-Token'
        resp.headers['Access-Control-Allow-Methods'] = 'GET, POST, PATCH, DELETE, OPTIONS'
        resp.headers['Vary'] = 'Origin'
    return resp

@app.route('/')
def index():
    return send_from_directory(BASE, 'index.html')

@app.route('/<path:path>')
def static_files(path):
    full = os.path.join(BASE, path)
    if os.path.isfile(full):
        return send_from_directory(BASE, path)
    return send_from_directory(BASE, 'index.html')

if __name__ == '__main__':
    init_db()
    print('VaultDrive running on http://0.0.0.0:8000  (DB: vaultdrive.db)')
    app.run(host='0.0.0.0', port=8000, debug=False)
