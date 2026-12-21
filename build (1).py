#!/usr/bin/env python3
"""Rebuild VaultDrive.html (standalone bundle) from index.html + css + app.js + local-backend.js."""
import re, sys

css = open('css/style.css').read()
app = open('js/app.js').read()
local = open('local-backend.js').read()

marker = '/* ============================================================\n   VaultDrive v3 — Full-stack (Flask + SQLite API)'
assert app.count(marker) == 1, 'splice marker missing'
combined = app.replace(marker, local + '\n' + marker)

html = open('index.html').read()
# inline style + script, dropping the external tags (with any ?v= cache-buster)
html = re.sub(r'<link rel="stylesheet" href="css/style\.css(\?v=\d+)?"\s*/?>', lambda m: '<style>\n' + css + '\n</style>', html, count=1)
html = re.sub(r'<script src="js/app\.js(\?v=\d+)?"></script>', lambda m: '<script>\n' + combined + '\n</script>', html, count=1)
assert 'src="js/app.js' not in html and 'href="css/style.css' not in html, 'external refs left'

open('VaultDrive.html', 'w').write(html)
print('VaultDrive.html rebuilt:', len(html), 'bytes')
