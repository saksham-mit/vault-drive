/* ---------- Storage quota (comes from the server / browser, never hardcoded) ---------- */
function quotaLimit(){
  const c=cache.cloud;
  if(c && c.limit>0) return c.limit;
  const d=cache.dashboard;
  if(d && d.stats && d.stats.limit>0) return d.stats.limit;
  if(window.VD_QUOTA_LIMIT>0) return window.VD_QUOTA_LIMIT;
  return 0;
}
function quotaLabel(){
  const l=quotaLimit();
  if(!l) return 'storage';
  return fmtSize(l).replace(/\.0\b/,'');
}
function quotaSource(){
  const src=(cache.cloud&&cache.cloud.limitSource)||(cache.dashboard&&cache.dashboard.stats&&cache.dashboard.stats.limitSource)||'';
  return src==='disk'?'server disk':(src==='cap'?'server quota':(src==='browser'?'this device':'storage'));
}

/* ---------- SAFE STORAGE (works even in sandboxed iframes where localStorage is blocked) ---------- */
const _memStore = {};
const Store = {
  get(k){ try { const v = window.localStorage.getItem(k); return v !== null ? v : (_memStore[k] ?? null); } catch(e){ return _memStore[k] ?? null; } },
  set(k,v){ try { window.localStorage.setItem(k,v); } catch(e){} _memStore[k]=v; },
  del(k){ try { window.localStorage.removeItem(k); } catch(e){} delete _memStore[k]; }
};

/* ============================================================
   VaultDrive v3 — Full-stack (Flask + SQLite API)
   Login/Create first → phone-style Files UI → real database
============================================================ */
const API = '';
let currentUser = null;
let currentView = 'dashboard';
let currentFilter = 'all';
let gridView = Store.get('vd_grid_view')==='1'; // default list view — like phone Files app
let searchQuery = '';
let vaultUnlocked = false;
let pinBuffer = '';
let pendingUploads = [];
let syncing = false;
let cache = { files: [], ids: [], shares: [], received: [], dashboard: null, cloud: null, activity: [] };

/* ---------- Helpers ---------- */
function authToken(){ try{ return Store.get('vd_token') || ''; }catch(e){ return ''; } }
function authQ(){ const t=authToken(); return t ? ('?token='+encodeURIComponent(t)) : ''; }
async function api(path, opts = {}) {
  const tok = authToken();
  const h = Object.assign({}, opts.headers || {});
  if (!(opts.body instanceof FormData) && !h['Content-Type']) h['Content-Type'] = 'application/json';
  if (tok && !h['X-Auth-Token']) h['X-Auth-Token'] = tok;
  const res = await fetch(API + path, Object.assign({}, opts, { credentials: 'include', headers: h }));
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'Request failed');
  return data;
}
function fmtSize(b){if(!b&&b!==0)return '—';if(b<1024)return b+' B';if(b<1048576)return (b/1024).toFixed(1)+' KB';if(b<1073741824)return (b/1048576).toFixed(1)+' MB';return (b/1073741824).toFixed(2)+' GB';}
function fmtDate(ts){return new Date(ts).toLocaleDateString('en-IN',{day:'numeric',month:'short',year:'numeric'});}
function timeAgo(ts){const s=(Date.now()-ts)/1000;if(s<60)return 'Just now';if(s<3600)return Math.floor(s/60)+'m ago';if(s<86400)return Math.floor(s/3600)+'h ago';if(s<2592000)return Math.floor(s/86400)+'d ago';return fmtDate(ts);}
function esc(s){return String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));}
function fileIcon(f){const icons={document:'▭',image:'▣',video:'▶',audio:'♪',archive:'▦',other:'◈'};return icons[f.type]||'◈';}
function thumbHTML(f){
  if(f.hasFile && f.type==='image') return `<div class="file-thumb"><img data-vdimg="${f.id}" alt=""></div>`;
  return `<div class="file-thumb">${fileIcon(f)}</div>`;
}
/* Hydrate <img data-vdimg> with real blob URL (local mode) or API URL (server mode) */
async function hydrateImages(root){
  const scope = root || document;
  const jobs = [];
  const one = async (el, id) => {
    if(!id || el.dataset.vdDone) return;
    el.dataset.vdDone='1';
    if(window.VDLocal && VDLocal.fileURL){
      const u = await VDLocal.fileURL(Number(id));
      if(u){ el.src = u; return; }
    }
    el.src='/api/files/'+id+'/view'+authQ();
  };
  for(const v of [...scope.querySelectorAll('video[data-vdthumb]')]) jobs.push(one(v, v.getAttribute('data-vdthumb')));
  for(const img of [...scope.querySelectorAll('img[data-vdimg]')]) jobs.push(one(img, img.getAttribute('data-vdimg')));
  for(const el of [...scope.querySelectorAll('[data-vdvid],[data-vdaud],[data-vdframe]')]){
    jobs.push(one(el, el.getAttribute('data-vdvid')||el.getAttribute('data-vdaud')||el.getAttribute('data-vdframe')));
  }
  await Promise.all(jobs);
}

/* ---------- Universal file access + in-app viewer helpers ---------- */
async function getFileBlob(id){
  if(window.VDLocal && VDLocal.fileURL){
    const u = await VDLocal.fileURL(Number(id));
    if(u){ try{ return await (await fetch(u)).blob(); }catch(e){} }
  }
  try{ const r = await fetch('/api/files/'+id+'/view',{credentials:'include',headers:authToken()?{'X-Auth-Token':authToken()}:undefined}); if(r.ok) return await r.blob(); }catch(e){}
  return null;
}
const VD_TEXT_EXTS=/^(txt|md|csv|tsv|json|js|jsx|ts|tsx|html?|css|scss|xml|ya?ml|log|ini|conf|cfg|py|java|c|cpp|h|hpp|sh|bash|sql|php|rb|go|rs|swift|kt|gradle|toml|env|gitignore|editorconfig)$/;
function vdIsTextFile(name,mime){
  const n=(name||'').toLowerCase(); const i=n.lastIndexOf('.');
  const ext=i===-1?n.slice(0,20):n.slice(i+1);
  return VD_TEXT_EXTS.test(ext)||/^(text\/|application\/(json|xml|javascript|x-sh|sql))/.test(mime||'');
}
/* PDF text extraction without any library (works in every mode) */
async function vdPdfExtractText(blob){
  try{
    const buf=new Uint8Array(await blob.arrayBuffer());
    const latin=new TextDecoder('latin1');
    const raw=latin.decode(buf);
    const chunks=[];
    const streamRe=/stream\r?\n?/g;
    let m;
    const tryInflate=async(bytes)=>{
      for(const fmt of ['deflate','deflate-raw']){
        try{
          const ds=new DecompressionStream(fmt);
          const out=await new Response(new Blob([bytes]).stream().pipeThrough(ds)).arrayBuffer();
          return latin.decode(out);
        }catch(e){}
      }
      return null;
    };
    while((m=streamRe.exec(raw))){
      const sStart=m.index+m[0].length;
      const sEnd=raw.indexOf('endstream',sStart);
      if(sEnd<0)break;
      const bytes=buf.subarray(sStart,sEnd);
      let text=null;
      if(/FlateDecode/.test(raw.slice(Math.max(0,m.index-200),m.index))) text=await tryInflate(bytes);
      if(text==null) text=latin.decode(bytes);
      chunks.push(text);
      streamRe.lastIndex=sEnd+9;
    }
    chunks.push(raw);
    const full=chunks.join('\n');
    const ops=[];
    const strRe=/\((?:\\[\s\S]|[^\\()])*\)|<[0-9A-Fa-f\s]{4,}>/g;
    let s;
    while((s=strRe.exec(full))){
      let val=s[0];
      if(val[0]==='<'){
        const hex=val.slice(1,-1).replace(/\s+/g,'');
        if(/^[0-9A-Fa-f]+$/.test(hex)&&hex.length%2===0){
          val=hex.replace(/(..)/g,'%$1');
          try{val=decodeURIComponent(val);}catch(e){val='';}
        }else val='';
      }else{
        val=val.slice(1,-1)
          .replace(/\\n/g,'\n').replace(/\\r/g,'\n').replace(/\\t/g,' ')
          .replace(/\\([()\\])/g,'$1')
          .replace(/\\(\d{1,3})/g,(mm,o)=>String.fromCharCode(parseInt(o,8)));
      }
      if(val.trim())ops.push(val);
    }
    return ops.join(' ').replace(/\s+/g,' ').trim();
  }catch(e){ return ''; }
}
/* Minimal ZIP reader for docx / xlsx / pptx text */
async function vdZipEntryText(blob, nameRe){
  try{
    const buf=new Uint8Array(await blob.arrayBuffer());
    const dv=new DataView(buf.buffer,buf.byteOffset);
    let eocd=-1;
    for(let i=buf.length-22;i>=Math.max(0,buf.length-66000);i--){
      if(dv.getUint32(i,true)===0x06054b50){eocd=i;break;}
    }
    if(eocd<0)return '';
    const count=dv.getUint16(eocd+10,true);
    let off=dv.getUint32(eocd+16,true);
    const dec=new TextDecoder('utf-8');
    for(let n=0;n<count;n++){
      if(off+46>buf.length||dv.getUint32(off,true)!==0x02014b50)break;
      const method=dv.getUint16(off+10,true);
      const compSize=dv.getUint32(off+20,true);
      const nameLen=dv.getUint16(off+28,true);
      const extraLen=dv.getUint16(off+30,true);
      const cmtLen=dv.getUint16(off+32,true);
      const lho=dv.getUint32(off+42,true);
      const name=dec.decode(buf.subarray(off+46,off+46+nameLen));
      if(nameRe.test(name)&&compSize>0&&lho+30<buf.length){
        const lNameLen=dv.getUint16(lho+26,true);
        const lExtraLen=dv.getUint16(lho+28,true);
        const dataStart=lho+30+lNameLen+lExtraLen;
        const data=buf.subarray(dataStart,Math.min(buf.length,dataStart+compSize));
        if(method===0)return dec.decode(data);
        for(const fmt of ['deflate-raw','deflate']){
          try{
            const ds=new DecompressionStream(fmt);
            const out=await new Response(new Blob([data]).stream().pipeThrough(ds)).arrayBuffer();
            return new TextDecoder('utf-8').decode(out);
          }catch(e){}
        }
      }
      off+=46+nameLen+extraLen+cmtLen;
    }
  }catch(e){}
  return '';
}
function vdXmlText(xml){
  return (xml||'')
    .replace(/<w:p [^>]*>|<w:p>|<\/w:p>|<a:p>|<\/a:p>|<\/si>|<\/row>/g,'\n')
    .replace(/<w:tab\s*\/>|<a:tab\s*\/>/g,'\t')
    .replace(/<[^>]+>/g,'')
    .replace(/&amp;/g,'&').replace(/&lt;/g,'<').replace(/&gt;/g,'>').replace(/&quot;/g,'"').replace(/&apos;/g,"'")
    .replace(/&#(\d+);/g,(mm,d)=>String.fromCharCode(+d))
    .replace(/\n{3,}/g,'\n\n').trim();
}
async function vdOfficeText(blob,name){
  const n=(name||'').toLowerCase();
  if(n.endsWith('.docx')) return vdXmlText(await vdZipEntryText(blob,/word\/document\.xml$/));
  if(n.endsWith('.pptx')) return vdXmlText(await vdZipEntryText(blob,/ppt\/slides\/slide\d+\.xml$/));
  if(n.endsWith('.xlsx')){
    const shared=vdXmlText(await vdZipEntryText(blob,/xl\/sharedStrings\.xml$/));
    const sheet=vdXmlText(await vdZipEntryText(blob,/xl\/worksheets\/sheet1\.xml$/));
    return (shared+'\n---\n'+sheet).trim();
  }
  return '';
}
async function vdPdfShowText(id){
  const body=document.getElementById('previewBody');
  if(!body) return;
  body.innerHTML='<div class="preview-loading">Extracting text…</div>';
  const blob=await getFileBlob(id);
  if(!blob){ body.innerHTML='<p class="muted">The stored copy is missing — re-upload the file.</p>'; return; }
  const txt=(await vdPdfExtractText(blob)).replace(/[ \t]+/g,' ').replace(/\n{3,}/g,'\n\n').trim();
  body.innerHTML=`<div class="viewer-doc">${txt
    ? `<div class="doc-label">Extracted document text · <a href="#" onclick="previewFile(${id});return false">back to pages</a></div><pre class="doc-view">${esc(txt)}</pre>`
    : `<div class="preview-meta"><p class="muted">This PDF is a scan with no readable text layer.<br><a href="#" onclick="previewFile(${id});return false">Back to the page view</a> or use Download.</p></div>`}</div>`;
}
async function vdRawText(blob){
  try{
    const buf=new Uint8Array(await blob.arrayBuffer());
    const s=new TextDecoder('latin1').decode(buf);
    const cleaned=s.replace(/[^\x09\x0a\x0d\x20-\x7e\u00a0-\uffff]/g,' ');
    const runs=cleaned.match(/[\x20-\x7e]{6,}/g)||[];
    return runs.join('\n').slice(0,200000);
  }catch(e){ return ''; }
}
function showToast(msg,type){
  const wrap=document.getElementById('toastWrap');
  const t=document.createElement('div');t.className='toast '+(type||'');t.textContent=msg;wrap.appendChild(t);
  setTimeout(()=>{t.style.opacity='0';t.style.transition='.3s';setTimeout(()=>t.remove(),300);},3200);
}

/* ---------- PUBLIC SHARE PAGE (/s/<token>) ---------- */
function currentShareToken(){
  const m=location.pathname.match(/\/s\/([A-Za-z0-9_-]+)/) || (location.hash||'').match(/^#s\/([A-Za-z0-9_-]+)/);
  return m?m[1]:null;
}
async function renderPublicShare(){
  const token=currentShareToken();
  if(!token) return false;
  document.body.classList.add('public-share');
  const shell=document.getElementById('authScreen');
  const app=document.getElementById('appShell');
  if(app) app.style.display='none';
  const nav=document.getElementById('bottomNav'); if(nav) nav.style.display='none';
  const fab=document.getElementById('fabUpload'); if(fab) fab.style.display='none';
  const ai=document.getElementById('aiWidget'); if(ai) ai.style.display='none';
  if(shell) shell.style.display='flex';
  const card=shell.querySelector('.auth-card');
  const tabs=shell.querySelector('.auth-tabs');
  if(tabs) tabs.style.display='none';
  const forms=[shell.querySelector('#loginForm'),shell.querySelector('#signupForm')];
  forms.forEach(f=>{ if(f) f.style.display='none'; });
  let box=document.getElementById('publicShareBox');
  if(!box){ box=document.createElement('div'); box.id='publicShareBox'; card.appendChild(box); }
  box.innerHTML='<h2 style="margin-top:16px">Shared file</h2><p class="form-sub">Opening secure share link…</p>';
  try{
    const r=await api('/api/public/share/'+token);
    const f=r.file, s=r.share;
    box.innerHTML=`<h2 style="margin-top:16px">${esc(f.name)}</h2>
      <p class="form-sub">Shared by VaultDrive user • ${fmtSize(f.size)} • ${esc(f.category||f.type)}${f.verified?' • ✓ Verified':''}</p>
      <div style="margin:16px 0;border:1px solid var(--border,#e5e5e5);border-radius:14px;padding:16px;text-align:center;background:var(--bg,#fafafa)">
        <div style="font-size:44px;margin-bottom:8px">${fileIcon(f)}</div>
        <b>${esc(f.name)}</b><p class="muted" style="font-size:13px;margin-top:4px">${s.permission==='download'?'View & download allowed':'View only'} • expires ${esc(s.expires)}</p>
      </div>
      ${s.permission==='download'?`<button class="btn-primary btn-full" onclick="downloadShared('${token}','${esc(f.name)}')">↓ Download file</button>`:'<p class="muted" style="font-size:13px;text-align:center">The owner allowed view only — download is disabled.</p>'}
      <p class="auth-foot" style="margin-top:16px"><a href="#" onclick="leaveShareView();return false;">Go to VaultDrive →</a></p>`;
  }catch(ex){
    box.innerHTML=`<h2 style="margin-top:16px">Link not available</h2><p class="form-sub">${esc(ex.message||'This share link is invalid or has expired.')}</p><p class="auth-foot" style="margin-top:16px"><a href="#" onclick="leaveShareView();return false;">Go to VaultDrive →</a></p>`;
  }
  return true;
}
async function downloadShared(token, name){
  try{
    const meta=await api('/api/public/share/'+token);       // JSON metadata
    const f=meta.file||{};
    const fname=name||f.name||'file';
    // Local (offline) mode: the bytes live in the browser
    if(window.VDLocal && VDLocal.fileURL){
      const u=await VDLocal.fileURL(f.id);
      if(u){ await saveBlobToDevice(u, fname, f.mime); return; }
    }
    // Server mode: hit the public endpoint, which sends Content-Disposition: attachment
    const url='/api/public/share/'+token+'/file';
    const a=document.createElement('a');
    a.href=url; a.download=fname; a.rel='noopener'; a.style.display='none';
    document.body.appendChild(a); a.click();
    setTimeout(()=>a.remove(),1500);
    showToast('Download started ✓','success');
  }catch(ex){ showToast(ex.message||'Download failed','error'); }
}
function leaveShareView(){
  document.body.classList.remove('public-share');
  history.replaceState(null,'','/');
  const box=document.getElementById('publicShareBox'); if(box) box.remove();
  const tabs=document.querySelector('#authScreen .auth-tabs'); if(tabs) tabs.style.display='';
  const lm=document.getElementById('loginForm'); if(lm) lm.style.display='block';
  const sm=document.getElementById('signupForm'); if(sm) sm.style.display='none';
  const ai=document.getElementById('aiWidget'); if(ai) ai.style.display='';
  boot();
}

/* ---------- AUTH ---------- */
function switchAuthTab(tab){
  document.getElementById('loginForm').style.display=tab==='login'?'block':'none';
  document.getElementById('signupForm').style.display=tab==='signup'?'block':'none';
  document.getElementById('tabLogin').classList.toggle('active',tab==='login');
  document.getElementById('tabSignup').classList.toggle('active',tab==='signup');
}
function togglePass(id,btn){const el=document.getElementById(id);el.type=el.type==='password'?'text':'password';btn.textContent=el.type==='password'?'◉':'◎';}
document.addEventListener('input',e=>{
  if(e.target.id==='signupPassword'){
    const v=e.target.value;
    const score=passwordStrength(v);
    const problem=validatePassword(v, document.getElementById('signupName')?.value.trim()||'', document.getElementById('signupEmail')?.value.trim()||'');
    document.getElementById('passBar').style.width=Math.min(100,score*20)+'%';
    document.getElementById('passHint').textContent=problem||(score<=2?'Weak — add a capital letter or symbol':score<=3?'Good — make it a bit longer':'Strong password ✓');
    document.getElementById('passHint').style.color=problem?'#b00020':'';
  }
});
async function handleSignup(e){
  e.preventDefault();
  const name=document.getElementById('signupName').value.trim();
  const email=document.getElementById('signupEmail').value.trim().toLowerCase();
  const password=document.getElementById('signupPassword').value;
  const confirm=document.getElementById('signupConfirm').value;
  const err=document.getElementById('signupError');err.style.display='none';
  if(!name||name.length<2){err.textContent='Please enter your full name';err.style.display='block';return;}
  if(!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)){err.textContent='Enter a valid email address';err.style.display='block';return;}
  const pwErr=validatePassword(password,name,email);
  if(pwErr){err.textContent=pwErr;err.style.display='block';return;}
  if(password!==confirm){err.textContent='Passwords do not match';err.style.display='block';return;}
  if(!document.getElementById('agreeTerms').checked){err.textContent='Please accept the Terms & Privacy Policy';err.style.display='block';return;}
  try{
    const data=await api('/api/signup',{method:'POST',body:JSON.stringify({name,email,password})});
    if(data.token) Store.set('vd_token',data.token);
    currentUser=data.user;enterApp();showToast('Account created! Welcome to VaultDrive','success');
  }catch(ex){err.textContent=ex.message;err.style.display='block';}
}
async function handleLogin(e){
  e.preventDefault();
  const email=document.getElementById('loginEmail').value.trim().toLowerCase();
  const password=document.getElementById('loginPassword').value;
  const err=document.getElementById('loginError');const btn=document.getElementById('loginBtn');
  err.style.display='none';btn.textContent='Logging in...';btn.disabled=true;
  try{
    const data=await api('/api/login',{method:'POST',body:JSON.stringify({email,password})});
    if(data.token) Store.set('vd_token',data.token);
    currentUser=data.user;enterApp();showToast('Welcome back, '+currentUser.name.split(' ')[0]+'!','success');
  }catch(ex){err.textContent=ex.message;err.style.display='block';}
  btn.textContent='Login to VaultDrive →';btn.disabled=false;
}
async function handleLogout(){await api('/api/logout',{method:'POST'}).catch(()=>{});try{Store.del('vd_token');}catch(e){}currentUser=null;['permModal','uploadModal','previewModal','shareModal','idModal','idViewModal','vaultPickModal'].forEach(id=>{const m=document.getElementById(id);if(m)m.style.display='none';});vaultUnlocked=false;document.getElementById('appShell').style.display='none';document.getElementById('bottomNav').style.display='none';document.getElementById('fabUpload').style.display='none';document.getElementById('authScreen').style.display='flex';['loginEmail','loginPassword','signupName','signupEmail','signupPassword','signupConfirm'].forEach(id=>{const el=document.getElementById(id);if(el)el.value='';});try{switchAuthTab('login');}catch(e){}showToast('Logged out securely','info');}
async function enterApp(){
  document.getElementById('authScreen').style.display='none';
  document.getElementById('appShell').style.display='flex';
  document.getElementById('bottomNav').style.display='flex';
  document.getElementById('fabUpload').style.display='grid';
  updateProfileUI();
  await refreshAll();
  switchView('dashboard');
  aiWelcome();
  /* permissions modal removed on request — file pickers work without any permissions */
}

/* ---------- App access permission (first use) ---------- */
/* Permission state is stored PER DEVICE (not synced), and we also query the
   real browser permission APIs so the dialog reflects reality on phone + laptop. */
function permKey(){ return 'vd_perms_'+(currentUser?currentUser.id:'anon')+'_'+deviceTag(); }
function deviceTag(){
  const ua=(navigator.userAgent||'')+(screen.width||'')+'x'+(screen.height||'');
  let h=0; for(let i=0;i<ua.length;i++){h=((h<<5)-h+ua.charCodeAt(i))|0;}
  return 'd'+Math.abs(h).toString(36);
}
function isTouchDevice(){ return ('ontouchstart' in window) || (navigator.maxTouchPoints>0); }
function askNotifOnly(){
  try{
    if(!('Notification' in window)) return showToast('Notifications are not available in this browser','info');
    Notification.requestPermission().then(r=>showToast(r==='granted'?'Notifications on ✓':'Notifications stay off','info')).catch(()=>showToast('Notifications stay off','info'));
  }catch(e){ showToast('Notifications stay off','info'); }
}

/* ---------- PROFILE / SETTINGS ---------- */
function updateProfileUI(){
  if(!currentUser)return;
  const initial=currentUser.name.charAt(0).toUpperCase();
  ['settingsAvatar'].forEach(id=>{const el=document.getElementById(id);if(el)el.textContent=initial;});
  document.getElementById('settingsName').value=currentUser.name;
  document.getElementById('settingsEmail').value=currentUser.email;
  const wt=document.getElementById('welcomeTitle'); if(wt) wt.textContent='Welcome back, '+currentUser.name.split(' ')[0];
  const se=document.getElementById('settingsEmailText'); if(se) se.textContent=currentUser.email;
  api('/api/vault/status').then(s=>{
    cache.vaultStatus=s;
    document.getElementById('vaultPinStatus').textContent=s.hasPin?'PIN is set ✓':'No PIN set yet — set one to use Private Vault';
    vaultUnlocked=s.unlocked;
    const cw=document.getElementById('curPinWrap');
    if(cw) cw.style.display=s.hasPin?'block':'none';
    const lbl=document.getElementById('pinFieldLabel');
    if(lbl) lbl.textContent=s.hasPin?'New PIN':'Create PIN';
    const btn=document.getElementById('setPinBtn');
    if(btn) btn.textContent=s.hasPin?'Change PIN':'Set PIN';
    refreshPrivPassUI(s);
  }).catch(()=>{});
  const tgl=document.getElementById('idPrivateToggle');
  if(tgl && cache.cloud) tgl.checked = cache.cloud.idPrivate !== false;
  // danger zone always starts locked
  lockDangerZone(true);
  const so=document.getElementById('soundToggle'); if(so) so.checked = Store.get('vd_sound') !== 'off';
}

/* ---------- DANGER ZONE: PIN-gated destructive actions ---------- */
let dangerOpen=false;
function lockDangerZone(silent){
  dangerOpen=false;
  const l=document.getElementById('dangerLocked'), u=document.getElementById('dangerUnlocked');
  if(l) l.style.display='block';
  if(u) u.style.display='none';
  const inp=document.getElementById('dangerPinInput'); if(inp) inp.value='';
  const err=document.getElementById('dangerPinError'); if(err) err.style.display='none';
  if(!silent) showToast('Danger Zone locked again ⬣','info');
}
async function unlockDangerZone(){
  const inp=document.getElementById('dangerPinInput');
  const err=document.getElementById('dangerPinError');
  const pin=(inp?.value||'').trim();
  if(!pin){ err.textContent='Enter your vault PIN'; err.style.display='block'; return; }
  try{
    await api('/api/vault/verify',{method:'POST',body:JSON.stringify({pin})});
    dangerOpen=true;
    document.getElementById('dangerLocked').style.display='none';
    document.getElementById('dangerUnlocked').style.display='block';
    if(inp) inp.value='';
    err.style.display='none';
    showToast('Danger Zone unlocked — be careful','success');
  }catch(ex){
    err.textContent=ex.message||'Incorrect PIN';
    err.style.display='block';
  }
}
async function clearAllFiles(){
  if(!dangerOpen) return showToast('Unlock the Danger Zone first','error');
  if(!confirm('Delete ALL your files permanently? This cannot be undone.')) return;
  const {files}=await api('/api/files?view=trash').catch(()=>({files:[]}));
  const all=await api('/api/files?view=all').catch(()=>({files:[]}));
  let n=0;
  for(const f of [...all.files,...files]){ await api('/api/files/'+f.id+'?forever=1',{method:'DELETE'}).catch(()=>{}); n++; }
  await refreshAll();
  showToast('Deleted '+n+' file(s) permanently','info');
}

/* ---------- Sound on actions ---------- */
function setSound(on){ Store.set('vd_sound', on?'on':'off'); if(on) beep('ok'); showToast(on?'Sounds ON ♪':'Sounds OFF','info'); }
let _audioCtx=null;
function beep(kind){
  if(Store.get('vd_sound')==='off') return;
  try{
    _audioCtx=_audioCtx||new (window.AudioContext||window.webkitAudioContext)();
    const ctx=_audioCtx;
    const notes = kind==='ok' ? [880,1175] : kind==='error' ? [220,165] : [660];
    notes.forEach((f,i)=>{
      const o=ctx.createOscillator(), g=ctx.createGain();
      o.type='sine'; o.frequency.value=f;
      const t=ctx.currentTime + i*0.07;
      g.gain.setValueAtTime(0.0001,t);
      g.gain.exponentialRampToValueAtTime(0.06,t+0.01);
      g.gain.exponentialRampToValueAtTime(0.0001,t+0.13);
      o.connect(g); g.connect(ctx.destination);
      o.start(t); o.stop(t+0.15);
    });
  }catch(e){}
}
async function saveProfile(){
  const name=document.getElementById('settingsName').value.trim();
  if(!name)return showToast('Name cannot be empty','error');
  try{await api('/api/profile',{method:'PATCH',body:JSON.stringify({name})});currentUser.name=name;updateProfileUI();showToast('Profile updated ✓','success');}
  catch(ex){showToast(ex.message,'error');}
}
function updateNewPassHint(){
  const v=document.getElementById('newPass')?.value||'';
  const bar=document.getElementById('newPassBar'), hint=document.getElementById('newPassHint');
  if(bar) bar.style.width=Math.min(100,passwordStrength(v)*20)+'%';
  if(hint){
    if(!v){ hint.textContent='8+ characters • letters + numbers • not your name or email'; hint.style.color=''; return; }
    const bad=validatePassword(v, currentUser?.name||'', currentUser?.email||'');
    hint.textContent=bad||'Strong password ✓'; hint.style.color=bad?'#b00020':'#0a7a2f';
  }
}
async function changePassword(){
  const cur=document.getElementById('curPass').value;
  const nw=document.getElementById('newPass').value;
  try{await api('/api/change-password',{method:'POST',body:JSON.stringify({current:cur,new:nw})});document.getElementById('curPass').value='';document.getElementById('newPass').value='';showToast('Password changed ✓','success');}
  catch(ex){showToast(ex.message,'error');}
}
const WEAK_PASSWORDS=['password','password1','12345678','123456789','qwerty123','iloveyou','admin123','welcome1','letmein1','abc12345'];
function validatePassword(pw,name,email){
  const p=String(pw||'');
  if(p.length<8) return 'Password must be at least 8 characters';
  if(!/[A-Za-z]/.test(p)||!/[0-9]/.test(p)) return 'Password must include both letters and numbers';
  if(WEAK_PASSWORDS.includes(p.toLowerCase())) return 'That password is too common — choose something unique';
  if(name && String(name).length>3 && p.toLowerCase().includes(String(name).toLowerCase().split(' ')[0])) return 'Password must not contain your name';
  if(email && String(email).split('@')[0].length>2 && p.toLowerCase().includes(String(email).split('@')[0].toLowerCase())) return 'Password must not contain your email';
  return null;
}
function passwordStrength(pw){
  const p=String(pw||''); let s=0;
  if(p.length>=8)s++; if(p.length>=12)s++;
  if(/[a-z]/.test(p)&&/[A-Z]/.test(p))s++;
  if(/[0-9]/.test(p))s++;
  if(/[^A-Za-z0-9]/.test(p))s++;
  return s;
}
const WEAK_PINS=['1234','12345','123456','0000','1111','2222','3333','4444','5555','6666','7777','8888','9999','abcd','password','qwerty','admin','111111','121212','abc123','a1b2c3'];
function validatePin(pin){
  const p=String(pin||'').trim();
  if(p.length<4||p.length>8) return 'PIN must be 4-8 characters';
  if(!/[A-Za-z]/.test(p)) return 'PIN must include at least one letter (e.g. a1b2)';
  if(!/[0-9]/.test(p)) return 'PIN must include at least one number';
  if(WEAK_PINS.includes(p.toLowerCase())) return 'That PIN is too easy to guess — try a mix like k7m2';
  if(/^(.)\1+$/.test(p)) return 'PIN cannot be all the same character';
  const seq='0123456789abcdefghijklmnopqrstuvwxyz', pl=p.toLowerCase();
  if(pl.length>=4 && (seq.includes(pl)||seq.split('').reverse().join('').includes(pl))) return 'PIN cannot be a simple sequence like 1234 or abcd';
  return null;
}
function pinStrength(pin){
  const p=String(pin||''); let s=0;
  if(p.length>=6)s++; if(p.length>=8)s++;
  if(/[a-z]/.test(p)&&/[A-Z]/.test(p))s++;
  if(/[0-9]/.test(p))s++;
  if(/[^A-Za-z0-9]/.test(p))s++;
  return s;
}
function updatePinStrength(){
  const v=(document.getElementById('vaultPinInput')?.value||'');
  const bar=document.getElementById('pinBar'); const hint=document.getElementById('pinHint');
  if(bar) bar.style.width=Math.min(100,pinStrength(v)*20)+'%';
  if(hint){
    if(!v){ hint.textContent='4–8 characters • must mix letters and numbers • avoid 1234 / abcd'; hint.style.color=''; return; }
    const bad=validatePin(v);
    hint.textContent=bad||'Strong passcode ✓';
    hint.style.color=bad?'#b00020':'#0a7a2f';
  }
}
async function setVaultPin(){
  const pin=document.getElementById('vaultPinInput').value.trim();
  const cur=document.getElementById('curPinInput')?.value.trim()||'';
  const hasPin=!!cache.vaultStatus?.hasPin;
  if(hasPin && !cur){ showToast('Enter your current PIN first','error'); return; }
  const bad=validatePin(pin);
  if(bad){ showToast(bad,'error'); updatePinStrength(); return; }
  try{
    await api('/api/vault/set-pin',{method:'POST',body:JSON.stringify({pin, current:cur})});
    document.getElementById('vaultPinInput').value='';
    const ci=document.getElementById('curPinInput'); if(ci) ci.value='';
    updatePinStrength();
    cache.vaultStatus=await api('/api/vault/status').catch(()=>({hasPin:true,unlocked:false}));
    updateProfileUI();showToast(hasPin?'Vault PIN changed ✓':'Vault PIN set ✓','success');}
  catch(ex){showToast(ex.message,'error');}
}
function resetVaultPin(){
  const ap=window.prompt('Enter your ACCOUNT login password to reset the vault password:');
  if(!ap) return;
  const p1=window.prompt('Pick a new vault password (4-8 letters + numbers):')||'';
  api('/api/vault/set-pin',{method:'POST',body:JSON.stringify({pin:p1,account_pass:ap})})
    .then(()=>{showToast('Vault password reset \u2713','success');renderVault();refreshPrivPassUI();})
    .catch(ex=>showToast(ex.message,'error'));
}
function createVaultPass(){
  const err=document.getElementById('vaultCreateErr');
  const p1=(document.getElementById('vaultNewPass')||{}).value||'';
  const p2=(document.getElementById('vaultNewPass2')||{}).value||'';
  const fail=(m)=>{ if(err){ err.textContent=m; err.style.display='block'; } };
  if(p1!==p2) return fail('Passwords do not match');
  api('/api/vault/set-pin',{method:'POST',body:JSON.stringify({pin:p1})})
    .then(()=>api('/api/vault/unlock-private',{method:'POST',body:JSON.stringify({pin:p1})}))
    .then(()=>{ if(err) err.style.display='none'; showToast('Vault password created \u2713','success'); renderVault(); refreshPrivPassUI(); })
    .catch(ex=>fail(ex.message));
}
function createIdPass(){
  const p1=(document.getElementById('idNewPass')||{}).value||'';
  const p2=(document.getElementById('idNewPass2')||{}).value||'';
  const err=document.getElementById('idPinError');
  const fail=(m)=>{ if(err){ err.textContent=m; err.style.display='block'; } };
  if(p1!==p2) return fail('Passwords do not match');
  api('/api/vault/set-pin',{method:'POST',body:JSON.stringify({pin:p1})})
    .then(()=>{ idUnlocked=true; if((document.getElementById('idRememberSession')||{}).checked){ try{ sessionStorage.setItem('vd_wallet_ok','1'); }catch(e){} } hideIdLock(); renderIds(); showToast('Wallet password created \u2713','success'); refreshPrivPassUI(); })
    .catch(ex=>fail(ex.message));
}
async function refreshPrivPassUI(s){
  try{
    s=s||await api('/api/vault/status');
    const el=document.getElementById('privPassStatus');
    if(el) el.textContent=s.hasPrivatePin?'Separate private vault password is set — the Private Vault asks for this password':(s.hasPin?'One password for both — your main vault PIN also opens the Private Vault':'No vault password yet — pick one below (it will open your Private Vault and ID Wallet)');
    const cw=document.getElementById('privCurWrap');
    if(cw) cw.style.display=(s.hasPin||s.hasPrivatePin)?'':'none';
    const b1=document.getElementById('privPassOneBtn');
    if(b1) b1.style.display=s.hasPrivatePin?'':'none';
  }catch(ex){}
}
async function setPrivatePass(){
  const cur=((document.getElementById('privCurPass')||{}).value||'').trim();
  const p1=((document.getElementById('privNewPass')||{}).value||'').trim();
  const p2=((document.getElementById('privNewPass2')||{}).value||'').trim();
  if(!p1||p1!==p2) return showToast('New private passwords do not match','error');
  const st=await api('/api/vault/status').catch(()=>({}));
  if(!st.hasPin&&!st.hasPrivatePin){
    // first-ever vault password: nothing to confirm against
    try{
      await api('/api/vault/set-pin',{method:'POST',body:JSON.stringify({pin:p1})});
      ['privCurPass','privNewPass','privNewPass2'].forEach(id=>{const e=document.getElementById(id);if(e)e.value='';});
      showToast('Vault password created \u2713','success');refreshPrivPassUI();
    }catch(ex){showToast(ex.message,'error');}
    return;
  }
  if(!cur) return showToast('Enter your current vault password','error');
  try{
    await api('/api/vault/set-private-pin',{method:'POST',body:JSON.stringify({pin:p1,current:cur})});
    ['privCurPass','privNewPass','privNewPass2'].forEach(id=>{const e=document.getElementById(id);if(e)e.value='';});
    showToast('Separate private vault password set ✓','success');refreshPrivPassUI();
  }catch(ex){showToast(ex.message,'error');}
}
async function useOnePass(){
  const cur=((document.getElementById('privCurPass')||{}).value||'').trim();
  if(!cur) return showToast('Enter your current vault password to confirm','error');
  try{
    await api('/api/vault/set-private-pin',{method:'POST',body:JSON.stringify({current:cur,clear:true})});
    const e=document.getElementById('privCurPass');if(e)e.value='';
    showToast('One vault password for everything ✓','success');refreshPrivPassUI();
  }catch(ex){showToast(ex.message,'error');}
}
async function clearAllData(){
  if(!dangerOpen) return showToast('Unlock the Danger Zone first','error');
  if(!confirm('Delete ALL your files, IDs and data? This cannot be undone.'))return;
  const {files}=await api('/api/files?view=trash').catch(()=>({files:[]}));
  const all=await api('/api/files?view=all').catch(()=>({files:[]}));
  for(const f of [...all.files,...files]) await api('/api/files/'+f.id+'?forever=1',{method:'DELETE'}).catch(()=>{});
  const {ids}=await api('/api/ids').catch(()=>({ids:[]}));
  for(const i of ids) await api('/api/ids/'+i.id,{method:'DELETE'}).catch(()=>{});
  await refreshAll();showToast('All data deleted','info');
}
function setTheme(t){document.body.classList.toggle('dark',t==='dark');document.getElementById('themeLight').classList.toggle('active',t==='light');document.getElementById('themeDark').classList.toggle('active',t==='dark');Store.set('vaultdrive_theme',t);}

/* ---------- NAVIGATION ---------- */
const viewHistory=[];
function goBack(){
  const prev=viewHistory.pop();
  switchView(prev&&prev!==currentView?prev:'dashboard',true);
  const tb=document.getElementById('topBackBtn'); if(tb) tb.style.display=viewHistory.length?'inline-block':'none';
}
function installBackButtons(){
  // every sub-screen and every dialog gets an obvious way back
  document.querySelectorAll('.view .page-head').forEach(ph=>{
    if(ph.dataset.backDone) return;
    const view=ph.closest('.view');
    if(!view||view.id==='view-dashboard') return;
    ph.dataset.backDone='1';
    const btn=document.createElement('button');
    btn.className='btn-outline back-btn'; btn.textContent='← Back'; btn.onclick=goBack;
    const host=ph.querySelector('.page-actions')||ph;
    host.insertBefore(btn,host.firstChild);
  });
  document.querySelectorAll('.modal-head').forEach(mh=>{
    if(mh.dataset.backDone) return;
    mh.dataset.backDone='1';
    const btn=document.createElement('button');
    btn.className='icon-btn back-btn'; btn.textContent='←'; btn.title='Back';
    btn.onclick=()=>{const ov=mh.closest('.modal-overlay');if(ov)ov.style.display='none';};
    mh.insertBefore(btn,mh.firstChild);
  });
  document.querySelectorAll('.lock-card').forEach(lc=>{
    if(lc.dataset.backDone) return;
    lc.dataset.backDone='1';
    const btn=document.createElement('button');
    btn.className='btn-outline back-btn'; btn.textContent='← Back'; btn.onclick=goBack;
    lc.insertBefore(btn,lc.firstChild);
  });
}
function switchView(view, noHistory){
  if(!noHistory && view!==currentView){ viewHistory.push(currentView); }
  // "always ask" mode: leaving the wallet surfaces locks it again
  const walletViews=view==='idwallet'||view==='idfiles';
  if((currentView==='idwallet'||currentView==='idfiles')&&!walletViews&&walletMode()==='always') idUnlocked=false;
  currentView=view;
  document.querySelectorAll('.nav-item[data-view]').forEach(b=>b.classList.toggle('active',b.dataset.view===view));
  document.querySelectorAll('.bottom-nav-item[data-view]').forEach(b=>b.classList.toggle('active',b.dataset.view===view));
  if((view==='idwallet'||view==='idfiles')&&!walletUnlocked()){
    // show the section behind, then the passcode overlay on top
    const vf=document.getElementById('view-files'); if(vf) vf.style.display=view==='idfiles'?'block':'none';
    const vw=document.getElementById('view-idwallet'); if(vw) vw.style.display=view==='idwallet'?'block':'none';
    ['dashboard','files','private','settings','cloud','shared','received'].forEach(v=>{
      if(v!=='files'){const el=document.getElementById('view-'+v);if(el)el.style.display='none';}
    });
    showIdLock();
    return;
  }
  hideIdLock();
  const tb0=document.getElementById('topBackBtn'); if(tb0) tb0.style.display=viewHistory.length?'inline-block':'none';
  const fileViews=['files','documents','downloads','audio','screenshots','images','videos','idfiles','starred','trash'];
  ['dashboard','files','private','idwallet','settings','cloud','shared','received'].forEach(v=>{
    const el=document.getElementById('view-'+v);
    if(el)el.style.display=(v===view||(fileViews.includes(view)&&v==='files'))?'block':'none';
  });
  const titles={files:'My Files',documents:'Documents',downloads:'Downloads',audio:'Audio',screenshots:'Screenshots',images:'Images',videos:'Videos',idfiles:'ID Files',starred:'Starred',trash:'Trash'};
  if(titles[view])document.getElementById('filesTitle').textContent=titles[view];

  const subs={files:'All your uploaded files',documents:'PDFs, Word docs, text files & more',downloads:'Files you downloaded',audio:'Music & audio files',screenshots:'Your screenshots',images:'Photos & images',videos:'Your videos — tap to play',idfiles:'Scans & photos of your ID documents — only ID files here',starred:'Your favourite files',trash:'Deleted files — restore or delete forever'};
  if(subs[view])document.getElementById('filesSub').textContent=subs[view];
  renderCurrent();
  try{ window.scrollTo(0,0); }catch(e){}
  closeSidebarMobile();window.scrollTo({top:0});
  document.getElementById('searchResults').style.display='none';
}
async function renderCurrent(){
  if(!currentUser)return;
  if(currentView==='dashboard')await renderDashboard();
  else if(currentView==='cloud')await renderCloud();
  else if(currentView==='shared')await renderShared();
  else if(currentView==='received')await renderReceived();
  else if(currentView==='private')await renderVault();
  else if(currentView==='idwallet')await renderIds();
  else await renderFiles();
}
function toggleSidebar(){document.getElementById('sidebar').classList.toggle('open');document.getElementById('sidebarOverlay').classList.toggle('show');}
function toggleSideCollapse(){
  document.body.classList.toggle('side-collapsed');
  Store.set('vd_side_collapsed',document.body.classList.contains('side-collapsed')?'1':'0');
}
if(Store.get('vd_side_collapsed')==='1')document.body.classList.add('side-collapsed');
function closeSidebarMobile(){if(window.innerWidth<=768){document.getElementById('sidebar').classList.remove('open');document.getElementById('sidebarOverlay').classList.remove('show');}}
document.addEventListener('click',e=>{
  const sr=document.getElementById('searchResults');
  if(sr&&!e.target.closest('.search-wrap'))sr.style.display='none';
});
function showNotifications(){
  const alerts=cache.dashboard?.alerts||[];
  if(alerts.length)showToast('⚠ '+alerts.length+' ID(s) expiring soon — check ID Wallet','info');
  else showToast('No new notifications','info');
  document.getElementById('notifDot').style.display='none';
}

/* ---------- DATA LOADING ---------- */
async function refreshAll(){
  if(!currentUser)return;
  const [dash,cloud,ids,shares,received]=await Promise.all([
    api('/api/dashboard').catch(()=>null),
    api('/api/cloud').catch(()=>null),
    api('/api/ids').catch(()=>({ids:[]})),
    api('/api/shares').catch(()=>({shares:[]})),
    api('/api/received').catch(()=>({received:[]})),
  ]);
  cache.dashboard=dash;cache.cloud=cloud;cache.ids=ids.ids;cache.shares=shares.shares;cache.received=received.received;
  cache.activity=dash?.activity||[];
  updateBadges();
  await renderCurrent();
}
function updateBadges(){ /* sidebar shows plain lines — no counters to update */ }

/* ---------- SEARCH ---------- */
async function onSearch(q){
  searchQuery=q.trim().toLowerCase();
  const box=document.getElementById('searchResults');
  if(!searchQuery){box.style.display='none';renderFiles();return;}
  const {files}=await api('/api/files?view=all&q='+encodeURIComponent(searchQuery)).catch(()=>({files:[]}));
  const ids=cache.ids.filter(i=>i.name.toLowerCase().includes(searchQuery)||i.type.toLowerCase().includes(searchQuery)||i.number.includes(searchQuery));
  const recv=cache.received.filter(r=>r.file_name.toLowerCase().includes(searchQuery));
  let html='';
  if(files.length)html+='<div class="sr-head">FILES</div>'+files.slice(0,6).map(f=>`<div class="sr-item" onclick="previewFile(${f.id});document.getElementById('searchResults').style.display='none'">${thumbHTML(f)}<div style="min-width:0"><b>${esc(f.name)}</b><span>${esc(f.category||f.type)} • ${fmtSize(f.size)}</span></div></div>`).join('');
  if(ids.length)html+='<div class="sr-head">ID WALLET</div>'+ids.map(i=>`<div class="sr-item" onclick="switchView('idwallet');document.getElementById('searchResults').style.display='none'"><div class="file-thumb">▭</div><div><b>${esc(i.type)} — ${esc(i.name)}</b><span>${esc(i.number)}</span></div></div>`).join('');
  if(recv.length)html+='<div class="sr-head">RECEIVED</div>'+recv.map(r=>`<div class="sr-item" onclick="switchView('received');document.getElementById('searchResults').style.display='none'"><div class="file-thumb">↙</div><div><b>${esc(r.file_name)}</b><span>from ${esc(r.from_name)}</span></div></div>`).join('');
  if(!html)html='<div class="sr-item"><span>No results for "'+esc(q)+'"</span></div>';
  html+=`<div class="sr-item" style="border-top:1px solid var(--border);margin-top:4px" onclick="switchView('files');document.getElementById('searchResults').style.display='none'"><b>View all results →</b></div>`;
  box.innerHTML=html;box.style.display='block';
  if(['files','documents','downloads','screenshots','images','starred','trash'].includes(currentView))renderFiles();
}

/* ---------- DASHBOARD ---------- */
function findDuplicates(files){
  const seen={};const dups=[];
  files.forEach(f=>{const k=f.name.toLowerCase()+'_'+(f.size||0);if(seen[k])dups.push(f);else seen[k]=f;});
  return dups;
}
function updateSyncUI(){
  const c=cache.cloud||{};
  const txt=c.enabled?(c.pending?c.pending+' waiting':'● Synced'):'○ Local only';
  const st=document.getElementById('syncStatusText'); if(st) st.textContent=txt;
  const sp=document.getElementById('syncPillText'); if(sp) sp.textContent=c.enabled?(c.pending?c.pending+' pending':'Synced'):'Local';
  const sd=document.getElementById('syncDot'); if(sd) sd.textContent=c.enabled?'●':'○';
}

async function syncNow(manual){
  try{
    const r=await api('/api/cloud/sync',{method:'POST'});
    cache.cloud=await api('/api/cloud').catch(()=>cache.cloud);
    updateSyncUI();
    if(manual) showToast('☁ Synced — '+((r&&r.synced)||0)+' file(s) updated','success');
    if(currentView==='cloud'&&typeof renderCloud==='function') renderCloud();
  }catch(ex){ if(manual) showToast(ex.message||'Sync failed','error'); }
}

/* ---------- shared all-files cache (one fetch serves many views) ---------- */
let _allFilesAt = 0;
async function loadAllFiles(){
  if(cache.filesAll && Date.now()-_allFilesAt < 30000) return cache.filesAll;
  cache.filesAll = await api('/api/files?view=all').then(r=>r.files).catch(()=>cache.filesAll||[]);
  _allFilesAt = Date.now();
  return cache.filesAll;
}

/* ---------- CLOUD SYNC view ---------- */
async function renderCloud(){
  cache.cloud = await api('/api/cloud').catch(()=>cache.cloud);
  const c = cache.cloud || {};
  const allFiles = await loadAllFiles();
  const used = c.used||0, pct = c.pct||0, limit = c.limit||quotaLimit();
  const cu=document.getElementById('cloudUsed'); if(cu) cu.textContent=fmtSize(used);
  const cl=document.getElementById('cloudLimit'); if(cl) cl.textContent=' of '+quotaLabel()+' used';
  const cf=document.getElementById('cloudFill'); if(cf) cf.style.width=Math.max(2,pct)+'%';
  const cp=document.getElementById('cloudPct'); if(cp) cp.textContent=pct+'%';
  const cfree=document.getElementById('cloudFree'); if(cfree) cfree.textContent=fmtSize(Math.max(0,limit-used))+' free';
  const at=document.getElementById('autoSyncToggle'); if(at) at.checked=c.enabled!==false;
  const pend=c.pending||0;
  const st=document.getElementById('cloudStatusTitle');
  if(st) st.textContent=!c.enabled?'Sync paused':(pend?pend+' file(s) waiting to sync':'All files synced');
  const ss=document.getElementById('cloudStatusSub');
  if(ss) ss.textContent=!c.enabled?'Turn sync on to keep your files up to date':'Last synced '+(c.lastSync?timeAgo(c.lastSync):'just now');
  const qc=document.getElementById('queueCount'); if(qc) qc.textContent=pend+' pending';
  const bd=document.getElementById('cloudBreakdown');
  if(bd){
    const cats=[['Documents','document'],['Downloads','download'],['Screenshots','screenshot'],['Images','image'],['Audio','audio'],['Videos','video'],['Private','private'],['Others','other']];
    bd.innerHTML=cats.map(([label,key])=>{
      const sz=allFiles.filter(f=>key==='private'?f.isPrivate:(['image','video','audio'].includes(key)?f.type===key:f.category===key)).reduce((a,f)=>a+(f.size||0),0);
      const p=used?Math.round(sz/used*100):0;
      return `<div class="bd-row"><span class="bd-label">${label}</span><div class="bd-bar"><div class="bd-fill" style="width:${p}%"></div></div><span class="bd-val">${fmtSize(sz)}</span></div>`;
    }).join('');
  }
  const q=document.getElementById('syncQueue');
  if(q){
    const order=[...allFiles].sort((a,b)=>(a.syncStatus==='pending'?0:1)-(b.syncStatus==='pending'?0:1));
    q.innerHTML=order.slice(0,25).map(f=>`<div class="recent-row"><div style="min-width:0"><b>${esc(f.name)}</b><span>${f.syncStatus==='pending'?'⏳ Waiting to sync':'☁ Synced'}</span></div><div class="rr-meta">${fmtSize(f.size)}</div></div>`).join('')||'<p class="muted">Nothing queued — everything is synced</p>';
  }
  const ac=document.getElementById('syncActivity');
  if(ac){
    const items=(cache.activity||[]).slice(0,12);
    ac.innerHTML=items.map(a=>`<div class="act-item"><span>${esc(a.icon||a.text?.slice(0,1)||'●')}</span><div>${esc(a.text||'')}<small>${timeAgo(a.created_at||a.ts||Date.now())}</small></div></div>`).join('')||'<p class="muted">No sync activity yet</p>';
  }
  updateSyncUI();
}
async function toggleAutoSync(on){
  await api('/api/cloud/settings',{method:'PATCH',body:JSON.stringify({enabled:!!on})}).catch(()=>{});
  cache.cloud=await api('/api/cloud').catch(()=>cache.cloud);
  updateSyncUI(); renderCloud();
  showToast(on?'Auto-sync is on':'Auto-sync paused','info');
}

/* ---------- files filters + grid/list toggle ---------- */
let activeFilter='all';
function setFilter(f){
  activeFilter=f||'all';
  document.querySelectorAll('[data-filter]').forEach(b=>b.classList.toggle('active',b.dataset.filter===activeFilter));
  renderFiles();
}
function applyGridView(){
  const grid=document.getElementById('filesGrid'); if(!grid) return;
  grid.classList.toggle('list-view',!gridView);
  const b=document.getElementById('viewToggleBtn'); if(b) b.textContent=gridView?'☰ List':'▦ Grid';
}
function toggleGridView(){
  gridView=!gridView;
  Store.set('vd_grid_view',gridView?'1':'0');
  applyGridView();
}
function openIdWalletFromEmpty(){ switchView('idwallet'); }

async function renderDashboard(){
  const d=cache.dashboard;if(!d)return;
  const s=d.stats;
  // storage meter lives in the sidebar widget — keep it fed
  const pct=s.pct;
  const sp=document.getElementById('storagePct'); if(sp) sp.textContent=pct+'%';
  const sf=document.getElementById('storageFill'); if(sf) sf.style.width=Math.max(2,pct)+'%';
  const st=document.getElementById('storageText'); if(st) st.textContent=fmtSize(s.used)+' of '+quotaLabel()+' used';
  updateSyncUI();
  // keep a full file list cached for previews/pickers
  const allFiles=await loadAllFiles();
  // expiry alerts (shown on the ID Wallet page)
  const ex=document.getElementById('expiryAlerts');
  if(ex) ex.innerHTML=d.alerts.length?d.alerts.map(a=>`<div class="alert-item">▭ <b>${esc(a.type)}</b> expires ${a.days<0?'already expired!':'in '+a.days+' days'} (${esc(a.expiry)})</div>`).join(''):'<p class="muted">No expiring IDs</p>';
  const nd=document.getElementById('notifDot');
  if(nd) nd.style.display=d.alerts.length?'block':'none';
  // Home = recent files only, newest first
  const rr=document.getElementById('recentFiles');
  const re=document.getElementById('recentEmpty');
  const recent=d.recent||[];
  if(rr) rr.innerHTML=recent.map(f=>`<div class="recent-row" onclick="previewFile(${f.id})">${thumbHTML(f)}<div style="min-width:0"><b>${esc(f.name)}</b><span>${esc(f.category||f.type)} • ${timeAgo(f.createdAt)}</span></div><div class="rr-meta">${fmtSize(f.size)}<br>${f.starred?'★':''} ${f.syncStatus==='synced'?'☁':'⏳'}</div></div>`).join('');
  if(re) re.style.display=recent.length?'none':'block';
}

async function renderFiles(){
  if(!currentUser)return;
  const viewAtStart=currentView;
  const sort=document.getElementById('sortSelect')?.value||'new';
  let {files}=await api('/api/files?view='+viewAtStart+'&sort='+sort+(searchQuery?'&q='+encodeURIComponent(searchQuery):'')).catch(()=>({files:[]}));
  _allFilesAt=0; // list changed — drop the all-files cache
  if(activeFilter&&activeFilter!=='all') files=files.filter(f=>activeFilter==='private'?f.isPrivate:(['image','video','audio'].includes(activeFilter)?f.type===activeFilter:(f.category===activeFilter||(activeFilter==='document'&&f.type==='document'))));
  if(currentView!==viewAtStart) return; // user moved on while this was loading
  if(currentFilter!=='all')files=files.filter(f=>f.type===currentFilter);
  const grid=document.getElementById('filesGrid');const empty=document.getElementById('filesEmpty');
  applyGridView();
  if(!files.length){
    grid.innerHTML='';
    const EM={
      trash:{icon:'⌫',h:'Trash is empty',p:'Files you delete land here — restore them or delete forever',cta:''},
      starred:{icon:'★',h:'No starred files',p:'Tap the ☆ star on any file to pin it here for quick access',cta:''},
      videos:{icon:'▶',h:'No videos yet',p:'Upload a video (mp4, mov, mkv…) — tap to play it right here',cta:'<button class="btn-primary" onclick="openUploadModal()">＋ Upload Videos</button>'},
      audio:{icon:'♪',h:'No audio yet',p:'Upload music or recordings (mp3, wav, m4a…)',cta:'<button class="btn-primary" onclick="openUploadModal()">＋ Upload Audio</button>'},
      screenshots:{icon:'◎',h:'No screenshots yet',p:'Your screenshots collect here',cta:''},
      downloads:{icon:'↓',h:'No downloads yet',p:'Files you download with ↓ Get — and installers — appear here',cta:''},
      images:{icon:'▣',h:'No images yet',p:'Upload photos and images',cta:''},
      documents:{icon:'▭',h:'No documents yet',p:'Upload PDFs, Word files or text documents',cta:''},
      idfiles:{icon:'🪪',h:'No ID files yet',p:'Add an ID from the ID Wallet — the document lands here',cta:'<button class="btn-primary" onclick="openIdWalletFromEmpty()">▭ Open ID Wallet</button>'},
      files:{icon:'▤',h:'No files here yet',p:'Upload your first file',cta:'<button class="btn-primary" onclick="openUploadModal()">＋ Upload Files</button>'}
    };
    const e=EM[currentView]||EM.files;
    empty.innerHTML=`<div class="empty-icon">${e.icon}</div><h3>${e.h}</h3><p>${e.p}</p>${e.cta||''}`;
    empty.style.display='block';return;
  }
  empty.style.display='none';
  grid.innerHTML=files.map(f=>{
    const isTrash=currentView==='trash';
    const preview=(f.hasFile&&f.type==='image')?`<img data-vdimg="${f.id}" alt="">`:((f.hasFile&&f.type==='video')?`<video data-vdthumb="${f.id}" muted preload="metadata"></video>`:fileIcon(f));
    return `<div class="file-card">
      <div class="file-preview" onclick="previewFile(${f.id})">${preview}
        <span class="file-cat-tag">${esc(f.category||f.type)}</span>
        ${isTrash?'':`<button class="file-star ${f.starred?'on':''}" title="${f.starred?'Remove star':'Star this file'}" onclick="event.stopPropagation();toggleStar(${f.id})">${f.starred?'★':'☆'}</button>`}
        <span class="sync-tag">${f.syncStatus==='synced'?'☁ Synced':'⏳ Pending'}</span>
      </div>
      <div class="file-info"><b title="${esc(f.name)}">${esc(f.name)}</b><span>${fmtSize(f.size)} • ${timeAgo(f.createdAt)}</span>${f.verified?'<div style="margin-top:5px"><span class="verified-badge">✓ Verified</span>'+(f.duplicate?' <span class="dup-badge">▦ Duplicate</span>':'')+'</div>':''}</div>
      <div class="file-actions">
        ${isTrash?`<button onclick="restoreFile(${f.id})">↩ Restore</button><button class="danger" onclick="deleteForever(${f.id})">⌫ Delete</button>`
        :`<button onclick="previewFile(${f.id})">◉ View</button><button onclick="toggleStar(${f.id})">${f.starred?'★ Unstar':'☆ Star'}</button><button onclick="downloadFile(${f.id})">↓ Get</button><button onclick="openShare(${f.id})">↗ Share</button><button onclick="shareOrOpen(${f.id})" title="Share with / Open with — uses your system menu">⇪ Open</button><button class="danger" onclick="trashFile(${f.id})">⌫</button>`}
      </div>
    </div>`;
  }).join('');
  hydrateImages(grid);
}
async function toggleStar(id){const f=cache.files?.find?.(x=>x.id===id);await api('/api/files/'+id,{method:'PATCH',body:JSON.stringify({starred:!(f?.starred)})}).catch(()=>{});await refreshAll();}
async function trashFile(id){await api('/api/files/'+id,{method:'PATCH',body:JSON.stringify({trashed:true})});await refreshAll();showToast('Moved to Trash','info');}
async function restoreFile(id){await api('/api/files/'+id,{method:'PATCH',body:JSON.stringify({trashed:false})});await refreshAll();showToast('Restored ✓','success');}
async function deleteForever(id){if(!confirm('Delete this file forever?'))return;await api('/api/files/'+id+'?forever=1',{method:'DELETE'});await refreshAll();showToast('Deleted forever','info');}
/* Cross-device download: works on desktop browsers, Android Chrome and iOS Safari */
async function saveBlobToDevice(url, name, mime){
  const isIOS=/iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform==='MacIntel' && navigator.maxTouchPoints>1);
  // 1. iOS: the share sheet can save to Files/Photos (a.download is ignored there)
  try{
    const res=await fetch(url);
    const blob=await res.blob();
    if(isIOS && navigator.canShare){
      try{
        const file=new File([blob], name, {type: blob.type || mime || 'application/octet-stream'});
        if(navigator.canShare({files:[file]})){
          await navigator.share({files:[file], title:name});
          showToast('Ready — choose "Save to Files" ✓','success');
          return true;
        }
      }catch(e){ /* user cancelled or unsupported -> fall through */ }
    }
    const objUrl=URL.createObjectURL(blob);
    const a=document.createElement('a');
    a.href=objUrl; a.download=name||'file'; a.rel='noopener';
    a.style.display='none';
    document.body.appendChild(a); a.click();
    setTimeout(()=>{ a.remove(); URL.revokeObjectURL(objUrl); }, 1500);
    showToast('Downloaded ✓','success');
    return true;
  }catch(e){
    // last resort: open in a new tab so the browser handles it
    try{ window.open(url,'_blank','noopener'); showToast('Opened in a new tab — save it from there','info'); return true; }catch(e2){}
    return false;
  }
}
function recordDownload(id){
  api('/api/files/'+id,{method:'PATCH',body:JSON.stringify({downloaded:true})}).catch(()=>{});
}
async function downloadFile(id){
  let name='file', mime='';
  if(window.VDLocal && VDLocal.fileURL){
    const u=await VDLocal.fileURL(id);
    const files=await VDLocal.currentUserFiles();
    const f=files.find(x=>x.id===id);
    name=(f&&f.name)||'file'; mime=(f&&f.mime)||'';
    if(u){ await saveBlobToDevice(u, name, mime); recordDownload(id); return; }
  }
  // server mode
  const files=cache.files||[];
  const f2=files.find(x=>x.id===id)||(cache.dashboard?.recent||[]).find(x=>x.id===id);
  if(f2) name=f2.name;
  await saveBlobToDevice('/api/files/'+id+'/download', name, f2&&f2.mime);
  recordDownload(id);
}
async function previewFile(id){
  let f=null;
  for(const v of ['all','idfiles','private']){
    const {files}=await api('/api/files?view='+v).catch(()=>({files:[]}));
    f=files.find(x=>x.id===id);
    if(f)break;
  }
  if(!f)f=(cache.dashboard?.recent||[]).find(x=>x.id===id);
  if(!f){showToast('File not found','error');return;}
  document.getElementById('previewTitle').textContent=f.name;
  const body=document.getElementById('previewBody');const foot=document.getElementById('previewFoot');
  const metaHtml=`<div class="preview-meta"><b>${esc(f.name)}</b><br>${fmtSize(f.size)} • ${esc(f.category||f.type)} • ${f.syncStatus==='synced'?'☁ Synced':'⏳ Pending'}${f.verified?' • ✓ Verified':''}${!f.hasFile?'<br>Demo file — no stored content.':''}</div>`;
  const footHtml=(extra)=>`<span class="muted" style="margin-right:auto;font-size:13px">${fmtSize(f.size)} • ${fmtDate(f.createdAt)} • ${esc(f.category||f.type)}${f.verified?' • ✓ Verified':''}</span>
    ${extra||''}
    <button class="btn-outline" onclick="openShare(${f.id})">↗ Share link</button>
    <button class="btn-outline" onclick="shareOrOpen(${f.id})">⇪ Share / Open with</button>
    <button class="btn-outline" onclick="downloadFile(${f.id})">↓ Download</button>
    <button class="btn-primary" onclick="closePreview()">Done</button>`;
  body.innerHTML='<div class="preview-loading">Opening…</div>';
  document.getElementById('previewModal').style.display='grid';
  if(!f.hasFile){ body.innerHTML=metaHtml; foot.innerHTML=footHtml(); return; }
  const blob=await getFileBlob(f.id);
  if(!blob){ body.innerHTML=metaHtml+'<p class="muted">The stored copy is missing — re-upload the file.</p>'; foot.innerHTML=footHtml(); return; }
  const isImg=f.type==='image'||/^image\//.test(f.mime||'');
  const isVid=f.type==='video'||/^video\//.test(f.mime||'');
  const isAud=f.type==='audio'||/^audio\//.test(f.mime||'');
  const isPdf=(f.mime==='application/pdf')||/\.pdf$/i.test(f.name);
  try{
    if(isImg){
      const u=URL.createObjectURL(blob);
      body.innerHTML=`<div class="viewer-media"><img src="${u}" alt="${esc(f.name)}"></div>`;
    }else if(isVid){
      const u=URL.createObjectURL(blob);
      body.innerHTML=`<div class="viewer-media"><video src="${u}" controls autoplay playsinline></video></div>`;
    }else if(isAud){
      const u=URL.createObjectURL(blob);
      body.innerHTML=`<div class="viewer-audio"><div class="viewer-audio-glyph">♪</div><audio src="${u}" controls autoplay></audio></div>`;
    }else if(isPdf){
      // real pages, fully open, scrollable — text view stays available as fallback
      const u=URL.createObjectURL(blob);
      body.innerHTML=`<div class="viewer-pdf"><iframe class="pdf-frame" src="${u}" title="${esc(f.name)}"></iframe>
        <div class="pdf-alt">Scroll inside the page area to read the whole document · <a href="#" onclick="vdPdfShowText(${f.id});return false">View as text</a></div></div>`;
    }else if(/\.docx$/i.test(f.name)||/\.pptx$/i.test(f.name)||/\.xlsx$/i.test(f.name)||/officedocument/.test(f.mime||'')){
      const txt=await vdOfficeText(blob,f.name);
      body.innerHTML=txt
        ? `<div class="viewer-doc"><div class="doc-label">Document text · scroll for the whole document</div><pre class="doc-view">${esc(txt)}</pre></div>`
        : `<div class="viewer-doc"><div class="doc-label">Document</div><p class="muted">Could not read this document's text — use Share / Open with or Download.</p></div>`;
    }else if(vdIsTextFile(f.name,f.mime)||/^text\//.test(f.mime||'')){
      let txt='';
      try{ txt=await blob.text(); }catch(e){}
      const cap=1000000;
      const trunc=txt.length>cap;
      if(trunc) txt=txt.slice(0,cap);
      body.innerHTML=`<div class="viewer-code"><pre class="code-view">${esc(txt)||'<span class="muted">Empty file</span>'}</pre></div>`
        + (trunc?`<p class="muted" style="font-size:12px;margin:8px 2px 0">Showing the first 1000k characters — use Download for the complete file.</p>`:'');
    }else{
      // legacy office / unknown binary: best-effort readable text, otherwise clear next steps
      const raw=await vdRawText(blob);
      body.innerHTML=(raw&&raw.length>200)
        ? `<div class="viewer-doc"><div class="doc-label">Readable text found in this file · scroll for everything</div><pre class="doc-view">${esc(raw)}</pre></div>`
        : metaHtml+'<p class="muted">No in-app viewer for this format — use Share / Open with or Download to open it in another app.</p>';
    }
  }catch(e){
    body.innerHTML=metaHtml+'<p class="muted">Could not render preview: '+esc(e.message||'unknown error')+'</p>';
  }
  foot.innerHTML=footHtml();
}
/* OS share sheet ("Share with / Open with") where the system supports it */
async function shareOrOpen(id){
  let name='file',mime='';
  if(window.VDLocal&&VDLocal.fileURL){
    const files=await VDLocal.currentUserFiles().catch(()=>[]);
    const f=files.find(x=>x.id===id); if(f){name=f.name;mime=f.mime||'';}
  }else{
    const f=(cache.files||[]).find(x=>x.id===id)||(cache.dashboard?.recent||[]).find(x=>x.id===id);
    if(f){name=f.name;mime=f.mime||'';}
  }
  const blob=await getFileBlob(id);
  if(!blob){showToast('File content not available','error');return;}
  const file=new File([blob],name,{type:blob.type||mime||'application/octet-stream'});
  if(navigator.canShare&&navigator.canShare({files:[file]})){
    try{ await navigator.share({files:[file],title:name}); showToast('Shared via system ✓','success'); return; }
    catch(e){ if(e&&e.name==='AbortError')return; }
  }
  try{
    const u=URL.createObjectURL(blob);
    const w=window.open(u,'_blank');
    if(w){showToast('Opened in a new tab — save or open it with any app','info');return;}
  }catch(e){}
  showToast('Sharing is not available here — use Download','info');
}
function closePreview(){document.getElementById('previewModal').style.display='none';}

/* ---------- UPLOAD ---------- */
function openUploadModal(privateMode){pendingUploads=[];renderUploadList();document.getElementById('uploadPrivate').checked=!!privateMode;document.getElementById('uploadModal').style.display='grid';}
function closeUploadModal(){document.getElementById('uploadModal').style.display='none';}
const dz=document.getElementById('dropzone');
['dragenter','dragover'].forEach(ev=>dz.addEventListener(ev,e=>{e.preventDefault();dz.classList.add('drag');}));
['dragleave','drop'].forEach(ev=>dz.addEventListener(ev,e=>{e.preventDefault();dz.classList.remove('drag');}));
dz.addEventListener('drop',e=>handleFiles(e.dataTransfer.files));
document.getElementById('fileInput').addEventListener('change',e=>{handleFiles(e.target.files);e.target.value='';});
['uploadPrivate'].forEach(id=>{const el=document.getElementById(id);if(el)el.addEventListener('change',renderUploadList);});
function handleFiles(fileList){
  const isPrivate=document.getElementById('uploadPrivate').checked;
  const cat='auto';
  [...fileList].forEach(file=>{
    if(file.size>50*1024*1024){showToast(file.name+' too large (max 50 MB)','error');return;}
    pendingUploads.push({file,cat,isPrivate});
  });
  renderUploadList();
}
/* Client-side preview of what the file is — mirrors local-backend detection */
const VD_ID_KEYS=/aadhaar|aadhar|pan|passport|licence|license|voter|idcard|id_card|id card|driving|ration|idproof|id_proof/;
function vdExtOf(n){const s=(n||'').toLowerCase();const i=s.lastIndexOf('.');return i===-1?'':s.slice(i+1);}
function vdDetectType(name,mime){
  const ext=vdExtOf(name), m=(mime||'').toLowerCase();
  if(/^(jpe?g|png|gif|webp|bmp|svg|heic|heif|tiff?)$/.test(ext))return 'image';
  if(/^(mp4|mov|mkv|avi|webm|m4v|flv|wmv|3gp)$/.test(ext))return 'video';
  if(/^(mp3|wav|ogg|m4a|flac|aac|opus|wma)$/.test(ext))return 'audio';
  if(/^(zip|rar|7z|tar|gz|bz2|xz)$/.test(ext))return 'archive';
  if(/^(pdf|docx?|txt|md|rtf|odt|xlsx?|csv|pptx?|odp|ods)$/.test(ext))return 'document';
  if(m.startsWith('image/'))return 'image';
  if(m.startsWith('video/'))return 'video';
  if(m.startsWith('audio/'))return 'audio';
  return 'document';
}
function vdLooksLikeId(name,mime){
  const n=(name||'').toLowerCase(), m=(mime||'').toLowerCase();
  const okType = m.startsWith('image/') || m.includes('pdf') || /\.(jpe?g|png|webp|pdf|heic|tiff?)$/.test(n);
  if(!okType) return false;
  if(/aadhaar|aadhar|passport|voter|epic|driving.?licen[cs]e|ration.?card|national.?id|nid|cnic|emirates|personalausweis|identity.?card|id[_-]?card|ssn|medicare|sin[_-]?card/.test(n)) return true;
  if(/(^|[^a-z])pan([^a-z]|$)/.test(n) && /card|scan|photo|copy/.test(n)) return true;
  if(/(^|[^a-z])id([^a-z]|$)/.test(n) && /card|scan|proof|copy/.test(n)) return true;
  return false;
}
function vdDetectCategory(name,mime,isPrivate){
  if(isPrivate)return 'private';
  const n=(name||'').toLowerCase(), t=vdDetectType(name,mime);
  if(vdLooksLikeId(name,mime))return 'idfile';
  if(/screenshot|screen[-_ ]?shot|screencap|scrnshot|snip/.test(n))return 'screenshot';
  if(/download|\(\d+\)|setup|installer|install|\.exe$|\.apk$|\.dmg$|\.msi$|\.deb$|whatsapp (image|video|audio)|telegram/.test(n))return 'download';
  if(/invoice|receipt|bill|statement|passbook|salary|payslip|marksheet|certificate|ticket|booking/.test(n))return 'document';
  if(t==='image')return 'image';
  if(t==='video')return 'video';
  if(t==='document')return 'document';
  return 'other';
}
const VD_CAT_LABEL={document:'▭ Document',download:'↓ Download',screenshot:'◎ Screenshot',image:'▣ Image',video:'▶ Video',idfile:'🪪 ID File',private:'⬣ Private',other:'◈ Other'};
function vdCatLabel(c){return VD_CAT_LABEL[c]||c;}

function renderUploadList(){
  document.getElementById('uploadList').innerHTML=pendingUploads.map((p,i)=>{
    const isPriv=document.getElementById('uploadPrivate').checked;
    const finalCat=vdDetectCategory(p.file.name,p.file.type,isPriv);
    return `<div class="upload-row"><span>${finalCat==='idfile'?'🪪':'◈'}</span><b>${esc(p.file.name)}</b><span class="muted">${fmtSize(p.file.size)}</span><span class="muted">${esc(vdCatLabel(finalCat))}</span><button onclick="removePending(${i})" style="color:#dc2626;font-weight:800">✕</button></div>`;
  }).join('') || '<p class="muted" style="font-size:13px;padding:8px 0">No files selected yet — drag files here or tap choose.</p>';
}
function removePending(i){pendingUploads.splice(i,1);renderUploadList();}
async function finishUpload(){
  if(!pendingUploads.length)return showToast('Select at least one file','error');
  const btn=event?.target;let count=0;
  for(const p of pendingUploads){
    const fd=new FormData();
    fd.append('file',p.file);fd.append('category','auto');fd.append('private',p.isPrivate?'1':'0');
    try{await api('/api/files/upload',{method:'POST',body:fd});count++;}
    catch(ex){showToast('Failed: '+p.file.name,'error');}
  }
  pendingUploads=[];closeUploadModal();await refreshAll();
  beep(count?'ok':'error');
  showToast(count+' file(s) uploaded ✓','success');
  setTimeout(()=>syncNow(false),800);
}

/* ---------- FILE VERIFICATION ---------- */
async function verifyAllFiles(){
  showToast('Verifying all files...','info');
  try{
    const r=await api('/api/files/verify-all',{method:'POST'});
    const rep=r.report;
    showToast('✓ Verification complete: '+rep.verified+'/'+rep.total+' files OK • '+rep.duplicates+' duplicate(s)','success');
    await refreshAll();
  }catch(ex){showToast(ex.message,'error');}
}

/* SMART ORGANISE (AI) */
async function smartOrganise(){
  const {files}=await api('/api/files?view=all').catch(()=>({files:[]}));
  let moved=0;
  for(const f of files){
    const name=f.name.toLowerCase();let newCat=f.category;
    if(/aadhaar|aadhar|pan|passport|licence|license|voter|idcard|id_card|id card|driving|ration/.test(name))newCat='idfile';
    else if(/screenshot|screen.?shot/.test(name))newCat='screenshot';
    else if(/\.(pdf|doc|docx|txt|md)$/.test(name)&&f.type==='document')newCat='document';
    else if(/download|setup|installer|\.exe$|\.apk$/.test(name))newCat='download';
    else if(f.type==='image'&&f.category!=='screenshot')newCat='image';
    if(newCat!==f.category){await api('/api/files/'+f.id,{method:'PATCH',body:JSON.stringify({category:newCat})}).catch(()=>{});moved++;}
  }
  await refreshAll();
  showToast(moved?('✦ AI organised '+moved+' file(s) ✓'):'✦ Everything already organised ✓','success');
}

/* ---------- SHARE ---------- */
let shareFileId=null;
async function openShare(id){
  shareFileId=id;
  const {files}=await api('/api/files?view=all').catch(()=>({files:[]}));
  const f=files.find(x=>x.id===id);if(!f)return;
  const existing=(cache.shares||[]).find(s=>s.file_id===id);
  const base=(/^https?:/.test(location.origin)?location.origin:'') || (location.origin==='null'? '' : location.origin);
  const link=existing?(base+'/s/'+existing.token):'';
  document.getElementById('shareBody').innerHTML=`
    <div class="recent-row" style="background:var(--bg);margin-bottom:14px">${thumbHTML(f)}<div style="min-width:0"><b>${esc(f.name)}</b><span>${fmtSize(f.size)} • ${esc(f.category||f.type)}</span></div></div>
    <label class="field"><span>Share Link ${existing?'(live ✓)':'(not created yet)'}</span>
      <div style="display:flex;gap:8px">
        <input type="text" id="shareLinkInput" value="${esc(link)}" placeholder="Tap 'Create Share Link' to generate…" readonly style="flex:1">
        <button type="button" class="btn-primary" onclick="copyShareLink()">Copy</button>
        <button type="button" class="btn-outline" onclick="testShareLink()" title="Open the link in a new tab">Open ↗</button>
      </div>
    </label>
    <label class="field"><span>Permission</span><select id="sharePerm" class="select"><option value="view" ${existing&&existing.permission==='view'?'selected':''}>View only</option><option value="download" ${existing&&existing.permission==='download'?'selected':''}>View + Download</option></select></label>
    <label class="field"><span>Expires</span><select id="shareExp" class="select"><option ${existing&&existing.expires==='7 days'?'selected':''}>7 days</option><option ${existing&&existing.expires==='30 days'?'selected':''}>30 days</option><option ${existing&&existing.expires==='Never'?'selected':''}>Never</option></select></label>
    <label class="field"><span>Share with (email, optional)</span><input type="email" id="shareEmail" value="${existing?esc(existing.shared_with||''):''}" placeholder="friend@example.com"></label>
    <div class="modal-foot"><button class="btn-outline" onclick="closeShare()">Cancel</button><button class="btn-primary" onclick="createShare()">${existing?'Update Share Link ↗':'Create Share Link ↗'}</button></div>
    <p class="muted" style="font-size:12px;margin-top:10px">${existing?'Anyone with this link can open the file. Revoke it anytime in Shared by Me.':'Anyone with the link can open this file.'}</p>`;
  document.getElementById('shareModal').style.display='grid';
}
function closeShare(){document.getElementById('shareModal').style.display='none';}
function copyShareLink(){const el=document.getElementById('shareLinkInput');el.select();try{navigator.clipboard.writeText(el.value).catch(()=>{try{document.execCommand('copy');}catch(e2){}});}catch(e){try{document.execCommand('copy');}catch(e2){}}showToast('Link copied ✓','success');}
async function createShare(){
  const perm=document.getElementById('sharePerm').value;
  const exp=document.getElementById('shareExp').value;
  const email=document.getElementById('shareEmail').value.trim();
  try{
    const r=await api('/api/files/'+shareFileId+'/share',{method:'POST',body:JSON.stringify({permission:perm,expires:exp,email})});
    const origin=(location.origin && location.origin!=='null')?location.origin:'';
    const url=origin+'/s/'+r.share.token;
    document.getElementById('shareLinkInput').value=url;
    cache.shares=await api('/api/shares').then(x=>x.shares).catch(()=>cache.shares);
    showToast(origin?'Share link created ↗':'Share created — token: '+r.share.token,'success');
  }catch(ex){showToast(ex.message,'error');}
}
function testShareLink(){
  const v=(document.getElementById('shareLinkInput')?.value||'').trim();
  if(!v) return showToast('Create the link first','info');
  if(!/^https?:/.test(v)) return showToast('This link has no public host here — copy it from the deployed app','info');
  window.open(v,'_blank');
}
async function renderShared(){
  const shares=cache.shares;
  document.getElementById('sharedEmpty').style.display=shares.length?'none':'block';
  document.getElementById('sharedList').innerHTML=shares.map(s=>`
    <div class="share-row">
      <div class="file-thumb">↗</div>
      <div style="min-width:180px"><b>${esc(s.file_name)}</b><p>Shared with ${esc(s.shared_with)} • ${esc(s.permission)} • expires ${esc(s.expires)} • ${timeAgo(s.created_at)}</p></div>
      <div class="share-link">/s/${esc(s.token)}</div>
      <button class="btn-outline" onclick="copyText('/s/${esc(s.token)}')">Copy</button>
      <button class="btn-outline" onclick="revokeShare(${s.id})">Revoke</button>
    </div>`).join('');
}
function copyText(t){const done=()=>showToast('Copied ✓','success');try{navigator.clipboard.writeText(t).then(done).catch(()=>{try{const ta=document.createElement('textarea');ta.value=t;document.body.appendChild(ta);ta.select();document.execCommand('copy');ta.remove();done();}catch(e2){done();}});}catch(e){done();}}
async function revokeShare(id){await api('/api/shares/'+id,{method:'DELETE'});cache.shares=await api('/api/shares').then(x=>x.shares).catch(()=>[]);renderShared();showToast('Share revoked','info');}

/* ---------- RECEIVED ---------- */
async function renderReceived(){
  initReceivePanel();
  const recv=cache.received;
  document.getElementById('receivedEmpty').style.display=recv.length?'none':'block';
  document.getElementById('receivedList').innerHTML=recv.map(r=>`
    <div class="recv-row">
      <div class="recv-avatar">${esc(r.from_name.charAt(0))}</div>
      <div style="min-width:200px;flex:1"><b>${esc(r.file_name)}</b><p>From ${esc(r.from_name)} (${esc(r.from_email)}) • ${fmtSize(r.size)} • ${timeAgo(r.created_at)}</p></div>
      ${r.status==='pending'
        ?`<button class="btn-primary" onclick="acceptReceived(${r.id})">✓ Save to My Files</button><button class="btn-outline" onclick="rejectReceived(${r.id})">Reject</button>`
        :`<span class="muted">✓ Saved</span>`}
    </div>`).join('');
}
async function acceptReceived(id){
  try{await api('/api/received/'+id+'/accept',{method:'POST'});cache.received=await api('/api/received').then(x=>x.received).catch(()=>[]);await refreshAll();showToast('Saved to My Files ✓ — syncing ☁','success');setTimeout(()=>syncNow(false),800);}
  catch(ex){showToast(ex.message,'error');}
}
/* ---------- RECEIVE A FILE (drag/drop, picker, or share link) ---------- */
function openReceiveModal(){ switchView('received'); }
/* Pick files that already live inside VaultDrive — no outside file browser */
let vaultPickSel=new Set();
function openVaultPicker(){
  vaultPickSel=new Set();
  const m=document.getElementById('vaultPickModal'); if(!m) return;
  m.style.display='grid';
  const s=document.getElementById('vaultPickSearch'); if(s) s.value='';
  renderVaultPicker();
}
function closeVaultPicker(){ const m=document.getElementById('vaultPickModal'); if(m) m.style.display='none'; }
async function renderVaultPicker(){
  const files=await loadAllFiles();
  const q=(document.getElementById('vaultPickSearch')?.value||'').toLowerCase();
  const list=files.filter(f=>!q||f.name.toLowerCase().includes(q));
  const el=document.getElementById('vaultPickList');
  el.innerHTML=list.map(f=>`<label class="pick-row"><input type="checkbox" ${vaultPickSel.has(f.id)?'checked':''} onchange="toggleVaultPick(${f.id},this.checked)"><span class="pick-name">${esc(f.name)}</span><span class="muted">${fmtSize(f.size)}</span></label>`).join('')||'<p class="muted">No files found</p>';
}
function toggleVaultPick(id,on){ if(on) vaultPickSel.add(id); else vaultPickSel.delete(id); }
async function confirmVaultPicker(){
  if(!vaultPickSel.size){ showToast('Pick at least one file','error'); return; }
  const fromName=(document.getElementById('recvFromName')?.value||'').trim()||'Someone';
  let ok=0;
  for(const id of vaultPickSel){
    const meta=(cache.filesAll||[]).find(x=>x.id===id);
    const blob=await getFileBlob(id);
    if(!blob){ showToast('Could not read '+(meta?meta.name:'file'),'error'); continue; }
    const fd=new FormData();
    fd.append('file',new File([blob],(meta&&meta.name)||'file',{type:(meta&&meta.mime)||blob.type||'application/octet-stream'}));
    fd.append('from_name',fromName);
    try{ await api('/api/received',{method:'POST',body:fd}); ok++; }
    catch(ex){ showToast('Could not receive '+(meta?meta.name:'file'),'error'); }
  }
  closeVaultPicker();
  cache.received=await api('/api/received').then(x=>x.received).catch(()=>[]);
  renderReceived(); updateBadges();
  if(ok) showToast(ok+' file(s) received from My Files ✓','success');
}
async function receiveFiles(fileList){
  if(!fileList || !fileList.length) return;
  const fromName=(document.getElementById('recvFromName')?.value||'').trim()||'Someone';
  let ok=0;
  for(const file of [...fileList]){
    if(file.size>50*1024*1024){showToast(file.name+' too large (max 50 MB)','error');continue;}
    const fd=new FormData();
    fd.append('file',file);
    fd.append('from_name',fromName);
    try{ await api('/api/received',{method:'POST',body:fd}); ok++; }
    catch(ex){ showToast('Could not receive '+file.name,'error'); }
  }
  cache.received=await api('/api/received').then(x=>x.received).catch(()=>[]);
  renderReceived(); updateBadges();
  if(ok) showToast(ok+' file(s) received — tap "Save to My Files" to keep ✓','success');
}
async function receiveFromLink(){
  const input=document.getElementById('recvLinkInput');
  const link=(input?.value||'').trim();
  if(!link) return showToast('Paste a share link first','error');
  try{
    await api('/api/received/from-link',{method:'POST',body:JSON.stringify({link})});
    input.value='';
    cache.received=await api('/api/received').then(x=>x.received).catch(()=>[]);
    renderReceived(); updateBadges();
    showToast('File added to Received ✓ — save it to My Files','success');
  }catch(ex){ showToast(ex.message,'error'); }
}
function initReceivePanel(){
  const drop=document.getElementById('recvDrop');
  const input=document.getElementById('recvFileInput');
  if(!drop||!input||drop.dataset.vdInit) return;
  drop.dataset.vdInit='1';
  ['dragenter','dragover'].forEach(ev=>drop.addEventListener(ev,e=>{e.preventDefault();drop.classList.add('drag');}));
  ['dragleave','drop'].forEach(ev=>drop.addEventListener(ev,e=>{e.preventDefault();drop.classList.remove('drag');}));
  drop.addEventListener('drop',e=>receiveFiles(e.dataTransfer.files));
  input.addEventListener('change',e=>{receiveFiles(e.target.files);e.target.value='';});
  const li=document.getElementById('recvLinkInput');
  if(li) li.addEventListener('keydown',e=>{if(e.key==='Enter'){e.preventDefault();receiveFromLink();}});
}

async function rejectReceived(id){await api('/api/received/'+id,{method:'DELETE'});cache.received=await api('/api/received').then(x=>x.received).catch(()=>[]);renderReceived();updateBadges();showToast('Rejected','info');}

/* ---------- VAULT ---------- */
async function renderVault(){
  const status=await api('/api/vault/status').catch(()=>({hasPin:false,unlocked:false,privUnlocked:false}));
  vaultUnlocked=!!status.privUnlocked;
  const needCreate=!status.hasPin&&!status.hasPrivatePin;
  const vc=document.getElementById('vaultCreate'); if(vc) vc.style.display=(!vaultUnlocked&&needCreate)?'flex':'none';
  document.getElementById('vaultLocked').style.display=(!vaultUnlocked&&!needCreate)?'flex':'none';
  document.getElementById('vaultUnlocked').style.display=vaultUnlocked?'block':'none';
  if(vaultUnlocked){
    const {files}=await api('/api/files?view=private').catch(()=>({files:[]}));
    const grid=document.getElementById('privateGrid');
    document.getElementById('privateEmpty').style.display=files.length?'none':'block';
    grid.innerHTML=files.map(f=>`<div class="file-card"><div class="file-preview" onclick="previewFile(${f.id})">${(f.hasFile&&f.type==='image')?`<img data-vdimg="${f.id}">`:fileIcon(f)}<span class="file-cat-tag">⬣ Private</span><span class="sync-tag">${f.syncStatus==='synced'?'☁':'⏳'}</span></div><div class="file-info"><b>${esc(f.name)}</b><span>${fmtSize(f.size)} • ${timeAgo(f.createdAt)}</span></div><div class="file-actions"><button onclick="previewFile(${f.id})">◉ View</button><button onclick="downloadFile(${f.id})">↓ Get</button><button class="danger" onclick="deleteForever(${f.id})">⌫</button></div></div>`).join('');
  } else { pinBuffer='';updatePinDots();buildPinPad();document.getElementById('pinError').style.display='none'; }
}
function buildPinPad(){const pad=document.getElementById('pinPad');if(!pad)return;const keys=['1','2','3','4','5','6','7','8','9','⌫','0','✓'];pad.innerHTML=keys.map(k=>`<button onclick="pinPress('${k}')">${k}</button>`).join('');}
function vaultTypeSubmit(){const el=document.getElementById('pinTyped'); if(!el)return; const v=el.value.trim(); if(!v)return; pinPress('__set__'+v);}
function updatePinDots(){const d=document.querySelectorAll('#pinDots span');d.forEach((s,i)=>s.classList.toggle('filled',i<pinBuffer.length));const r=document.getElementById('pinTyped');if(r)r.value='';}
async function pinPress(k){
  if(k==='⌫'){pinBuffer=pinBuffer.slice(0,-1);updatePinDots();return;}
  if(k==='✕'){pinBuffer='';updatePinDots();return;}
  const typed=String(k).startsWith('__set__')?String(k).slice(7):null;
  const submit=k==='✓';
  if(typed!==null){ pinBuffer=typed; updatePinDots(); }
  else if(!submit){ if(pinBuffer.length>=8)return; pinBuffer+=String(k); updatePinDots(); }
  if((typed!==null||submit) && !pinBuffer) return;
  const shouldTry = typed!==null || submit || pinBuffer.length===8;
  if(shouldTry){
    try{await api('/api/vault/unlock-private',{method:'POST',body:JSON.stringify({pin:pinBuffer})});vaultUnlocked=true;const t=document.getElementById('pinTyped');if(t)t.value='';await renderVault();showToast('Vault unlocked','success');}
    catch(ex){
      // 4-7 char passcodes are valid too: try once we hit 4..8 only via explicit submit
      document.getElementById('pinError').textContent=ex.message;document.getElementById('pinError').style.display='block';
      pinBuffer='';setTimeout(updatePinDots,300);
    }
  }
}
async function tryUnlockVault(pin){
  try{await api('/api/vault/unlock',{method:'POST',body:JSON.stringify({pin})});vaultUnlocked=true;return true;}catch(e){throw e;}
}
async function lockVault(){await api('/api/vault/lock-private',{method:'POST'});vaultUnlocked=false;await renderVault();showToast('Vault locked','info');}

/* ---------- ID WALLET (Private) ---------- */
let idUnlocked=false;
/* Lock mode: 'always' = ask every time the wallet is opened (default).
   'session' = ask once; stays open until the app/page is reopened. */
function walletMode(){ return Store.get('vd_wallet_mode')==='session'?'session':'always'; }
function setWalletMode(m){
  Store.set('vd_wallet_mode', m==='session'?'session':'always');
  if(m!=='session') sessionStorage.removeItem('vd_wallet_ok');
  showToast(m==='session'?'Passcode: once per session — until you reopen the app/page':'Passcode: always asked when opening the wallet','info');
}
function walletUnlocked(){
  if(idUnlocked) return true;
  if(walletMode()==='session' && sessionStorage.getItem('vd_wallet_ok')==='1'){ idUnlocked=true; return true; }
  return false;
}
function showIdLock(){
  const ov=document.getElementById('idLockOverlay');
  if(ov){ ov.style.display='flex'; const inp=document.getElementById('idPassInput'); if(inp){ inp.value=''; setTimeout(()=>inp.focus(),50); } }
  const err=document.getElementById('idPinError'); if(err){ err.style.display='none'; err.textContent=''; }
  api('/api/vault/status').then(st=>{
    const needCreate=!st.hasPin&&!st.hasPrivatePin;
    const uw=document.getElementById('idUnlockWrap'), cw=document.getElementById('idCreateWrap');
    const t=document.getElementById('idLockTitle'), h=document.getElementById('idLockHint');
    if(uw) uw.style.display=needCreate?'none':'block';
    if(cw) cw.style.display=needCreate?'block':'none';
    if(t) t.textContent=needCreate?'Create your wallet password':'ID Wallet locked';
    if(h) h.textContent=needCreate?'No password exists yet — pick one now to protect your IDs':'Enter your vault password to open your IDs and ID files';
  }).catch(()=>{});
}
function hideIdLock(){ const ov=document.getElementById('idLockOverlay'); if(ov) ov.style.display='none'; }
async function idUnlockSubmit(){
  const inp=document.getElementById('idPassInput');
  const v=(inp&&inp.value||'').trim();
  if(!v){ const err=document.getElementById('idPinError'); if(err){ err.textContent='Enter your passcode'; err.style.display='block'; } return; }
  try{
    await api('/api/vault/unlock',{method:'POST',body:JSON.stringify({pin:v})});
    idUnlocked=true;
    const remember=document.getElementById('idRememberSession');
    if(remember && remember.checked){ Store.set('vd_wallet_mode','session'); sessionStorage.setItem('vd_wallet_ok','1'); }
    hideIdLock();
    await renderCurrent();
    showToast('ID Wallet unlocked','success');
  }catch(ex){
    const err=document.getElementById('idPinError');
    if(err){ err.textContent=ex.message||'Wrong passcode'; err.style.display='block'; }
    if(inp){ inp.value=''; inp.focus(); }
  }
}
const idNumShown=new Set();
function maskIdNumber(n){
  n=String(n||''); let out=''; let keep=Math.min(4,[...n].filter(c=>/[\w]/.test(c)).length);
  for(let i=n.length-1;i>=0;i--){ const c=n[i];
    if(/[\w]/.test(c)){ if(keep>0){ keep--; out=c+out; } else out='X'+out; }
    else out=c+out; }
  return out;
}
function toggleIdNum(id){
  const el=document.getElementById('idnum-'+id); if(!el) return;
  const doc=cache.ids.find(x=>x.id===id); if(!doc) return;
  if(idNumShown.has(id)){ idNumShown.delete(id); el.textContent=maskIdNumber(doc.number); }
  else { idNumShown.add(id); el.textContent=doc.number; }
  const btn=el.parentElement&&el.parentElement.querySelector('.id-eye');
  if(btn){ btn.textContent=idNumShown.has(id)?'🙈':'👁'; btn.title=idNumShown.has(id)?'Hide number':'Show number'; }
}
function copyIdNum(id){
  const doc=cache.ids.find(x=>x.id===id); if(!doc) return;
  copyText(doc.number); showToast('Number copied \u2713','success');
}
async function renderIds(){
  const sel=document.getElementById('walletModeSelect'); if(sel) sel.value=walletMode();
  const locked=!walletUnlocked();
  const onWalletSurface=currentView==='idwallet'||currentView==='idfiles';
  if(locked){ if(onWalletSurface) showIdLock(); return; }
  hideIdLock();
  const ids=cache.ids;
  document.getElementById('idEmpty').style.display=ids.length?'none':'block';
  document.getElementById('idGrid').innerHTML=ids.map(id=>{
    const vBadge = id.verified
      ? `<span class="id-verified">✓ Verified</span>`
      : `<span class="id-unverified">⚠ Unverified</span>`;
    const shown = idNumShown.has(id.id);
    return `<div class="id-card">
      <div class="id-top"><span class="id-type">${esc(id.country||'')} · ${esc(id.type)}</span>${vBadge}</div>
      ${id.id_file_id?((id.id_file_mime||'').startsWith('image/')?`<div class="id-thumb" onclick="viewId(${id.id})"><img data-vdimg="${id.id_file_id}" alt="ID document"><div class="id-thumb-tag">📎 ${esc(id.id_file_name||'Document attached')}</div></div>`:`<div class="id-thumb id-thumb-doc" onclick="viewId(${id.id})"><div class="id-doc-glyph">${(id.id_file_mime||'').includes('pdf')?'▤ PDF':'▤ DOC'}</div><div class="id-thumb-tag">📎 ${esc(id.id_file_name||'Document attached')}</div></div>`):`<div class="id-chip-big">▭</div>`}
      <div class="id-name">${esc(id.name)}</div>
      <div class="id-number"><span class="id-num-text" id="idnum-${id.id}">${esc(shown?id.number:maskIdNumber(id.number))}</span><span class="id-num-tools"><button type="button" class="id-eye" onclick="toggleIdNum(${id.id})" title="${shown?'Hide number':'Show number'}">${shown?'🙈':'👁'}</button><button type="button" class="id-eye" onclick="copyIdNum(${id.id})" title="Copy full number">⧉ Copy</button></span></div>
      <div class="id-meta">${id.dob?`<div><span>DOB</span>${id.dob}</div>`:''}${id.authority?`<div><span>Issued by</span>${esc(id.authority)}</div>`:''}${id.expiry?`<span class="id-expiry">Expires ${id.expiry}</span>`:`<span class="id-expiry" style="color:#0a7a2f">No expiry</span>`}</div>
      <div class="id-actions">
        <button onclick="viewId(${id.id})">◉ View</button>
        <button onclick="verifyIdRecord(${id.id})">✓ Verify</button>
        ${id.id_file_id?'':`<button onclick="attachIdFile(${id.id})">＋ Attach File</button>`}
        <button onclick="editId(${id.id})">✎ Edit</button>
        <button onclick="deleteId(${id.id})">⌫ Delete</button>
      </div>
    </div>`;
  }).join('');
  setTimeout(()=>hydrateImages(document.getElementById('idGrid')), 50);
}

/* Direct attach: upload a scan/PDF to an existing ID without opening the form */
let attachTargetId=null;
function attachIdFile(id){ attachTargetId=id; const i=document.getElementById('idAttachInput'); if(i){ i.value=''; i.click(); } }
async function onIdAttachPick(input){
  const f=input.files&&input.files[0]; if(!f||!attachTargetId) return;
  try{
    const fd=new FormData(); fd.append('file',f); fd.append('category','idfile'); fd.append('id_record',String(attachTargetId));
    const r2=await api('/api/files/upload',{method:'POST',body:fd});
    cache.ids=await api('/api/ids').then(x=>x.ids).catch(()=>cache.ids);
    await renderIds();
    if(r2 && r2.idOk===false) showToast('Document attached — but the content checks did NOT pass (status: \u26a0 Unverified)','error');
    else showToast('Document attached \u2713','success');
  }catch(ex){ showToast(ex.message||'Upload failed','error'); }
}
/* Ask the backend to re-verify an ID against its attached file */
async function verifyIdRecord(id){
  try{
    const r=await api('/api/ids/'+id+'/verify',{method:'POST'});
    cache.ids=await api('/api/ids').then(x=>x.ids).catch(()=>cache.ids);
    await renderIds();
    if(r.ok) showToast('ID verified ✓ — '+(r.checks||[]).filter(c=>c.ok).length+' content checks passed','success');
    else showToast('ID not verified: '+(r.notes||[]).join(' · '),'error');
  }catch(ex){ showToast(ex.message,'error'); }
}
function lockIdWallet(){
  idUnlocked=false;
  sessionStorage.removeItem('vd_wallet_ok');
  renderIds();
  showToast('ID Wallet locked','info');
}
async function toggleIdPrivate(on){
  await api('/api/cloud/settings',{method:'PATCH',body:JSON.stringify({idPrivate:on})}).catch(()=>{});
  if(cache.cloud)cache.cloud.idPrivate=on;
  if(!on)idUnlocked=true;
  showToast(on?'ID Wallet is now private ⬣':'ID Wallet lock OFF','info');
  if(currentView==='idwallet')renderIds();
}
/* ---------- ID DOCUMENT WIZARD: country -> document type -> fields ---------- */
const ID_COUNTRIES = {
  'India': {
    docs: {
      'Aadhaar Card': { number: '12 digits (e.g. 1234 5678 9012)', hint: '12-digit UID issued by UIDAI. Mask the last 4 digits if you prefer.', authority: 'UIDAI, Govt. of India', fields: [{ id:'idGender', label:'Gender', type:'select', options:['','Female','Male','Other'] }, { id:'idAddress', label:'Address (as on Aadhaar)', type:'text', placeholder:'Optional' }] },
      'PAN Card': { number: '10 characters (e.g. ABCDE1234F)', hint: 'Permanent Account Number — 5 letters, 4 digits, 1 letter.', authority: 'Income Tax Department', fields: [{ id:'idFatherName', label:"Father's Name", type:'text', placeholder:'As on PAN' }] },
      'Passport': { number: '8 characters (e.g. A1234567)', hint: 'Indian passport number: 1 letter + 7 digits.', authority: 'Ministry of External Affairs', fields: [{ id:'idPlaceOfIssue', label:'Place of Issue', type:'text', placeholder:'e.g. Bhopal' }, { id:'idNationality', label:'Nationality', type:'text', placeholder:'Indian' }] },
      'Driving Licence': { number: '15 characters (e.g. MP04 20190012345)', hint: 'State code + RTO + year + serial.', authority: 'State RTO', fields: [{ id:'idVehicleClasses', label:'Vehicle Classes', type:'text', placeholder:'e.g. LMV, MCWG' }] },
      'Voter ID (EPIC)': { number: '10 characters (e.g. ABC1234567)', hint: 'EPIC number printed on the voter card.', authority: 'Election Commission of India', fields: [{ id:'idConstituency', label:'Constituency', type:'text', placeholder:'Optional' }] },
      'Ration Card': { number: 'Card / Aadhaar-linked number', hint: 'State-issued ration card number.', authority: 'State Food & Civil Supplies Dept.', fields: [{ id:'idCardCategory', label:'Card Category', type:'text', placeholder:'e.g. APL / BPL / AAY' }] },
      'Senior Citizen / Pension Card': { number: 'Card number', hint: 'Pension or senior-citizen card number.', authority: 'State / Central Govt.', fields: [] },
      'Student ID': { number: 'Enrolment / Roll number', hint: 'School or college ID number.', authority: 'Institution', fields: [{ id:'idCourse', label:'Course / Class', type:'text', placeholder:'e.g. B.Tech CSE' }] }
    }
  },
  'United States': {
    docs: {
      "Driver's License": { number: 'State licence number', hint: 'Format varies by state.', authority: 'State DMV', fields: [{ id:'idState', label:'State', type:'text', placeholder:'e.g. California' }, { id:'idVehicleClasses', label:'Class', type:'text', placeholder:'e.g. C' }] },
      'Passport': { number: '9 digits', hint: 'US passport book number is 9 digits.', authority: 'U.S. Department of State', fields: [{ id:'idNationality', label:'Nationality', type:'text', placeholder:'American' }] },
      'Social Security Card': { number: '9 digits (SSN)', hint: 'Only store if you really need to.', authority: 'Social Security Administration', fields: [] },
      'State ID Card': { number: 'State ID number', hint: 'Non-driver state identification card.', authority: 'State DMV', fields: [{ id:'idState', label:'State', type:'text', placeholder:'e.g. Texas' }] }
    }
  },
  'United Kingdom': {
    docs: {
      'Passport': { number: '9 digits', hint: 'UK passport number is 9 digits.', authority: 'HM Passport Office', fields: [{ id:'idNationality', label:'Nationality', type:'text', placeholder:'British' }] },
      "Driving Licence": { number: '16 characters', hint: 'UK licence: 16-character driver number.', authority: 'DVLA', fields: [{ id:'idVehicleClasses', label:'Categories', type:'text', placeholder:'e.g. B, AM' }] },
      'BRP / Residence Permit': { number: 'Permit number', hint: 'Biometric Residence Permit number.', authority: 'UK Home Office', fields: [] },
      'National Insurance Card': { number: '2 letters + 6 digits + 1 letter', hint: 'e.g. QQ 12 34 56 C.', authority: 'HMRC', fields: [] }
    }
  },
  'Canada': {
    docs: {
      "Driver's Licence": { number: 'Provincial number', hint: 'Format varies by province.', authority: 'Provincial Ministry of Transport', fields: [{ id:'idProvince', label:'Province', type:'text', placeholder:'e.g. Ontario' }] },
      'Passport': { number: '2 letters + 6 digits', hint: 'Canadian passport number.', authority: 'Immigration, Refugees and Citizenship Canada', fields: [] },
      'Health Card': { number: 'Provincial health number', hint: 'Provincial health insurance card.', authority: 'Provincial Health Authority', fields: [] },
      'SIN Card': { number: '9 digits', hint: 'Social Insurance Number.', authority: 'Service Canada', fields: [] }
    }
  },
  'Australia': {
    docs: {
      "Driver's Licence": { number: 'State licence number', hint: 'Format varies by state.', authority: 'State Roads Authority', fields: [{ id:'idState', label:'State', type:'text', placeholder:'e.g. NSW' }] },
      'Passport': { number: '8 characters', hint: 'Australian passport number.', authority: 'Department of Foreign Affairs', fields: [] },
      'Medicare Card': { number: '10 digits + 1', hint: 'Medicare card number.', authority: 'Services Australia', fields: [] },
      'Tax File Number': { number: '9 digits', hint: 'Keep this private.', authority: 'Australian Taxation Office', fields: [] }
    }
  },
  'United Arab Emirates': {
    docs: {
      'Emirates ID': { number: '15 digits (784-YYYY-NNNNNNN-N)', hint: 'Emirates ID number.', authority: 'ICP', fields: [] },
      'Passport': { number: 'Alphanumeric', hint: 'UAE passport number.', authority: 'General Directorate of Residency', fields: [] },
      "Driving Licence": { number: 'Licence number', hint: 'UAE driving licence number.', authority: 'RTA / Police', fields: [] }
    }
  },
  'Pakistan': {
    docs: {
      'CNIC / NADRA Card': { number: '13 digits (e.g. 35202-1234567-1)', hint: 'Computerised National Identity Card.', authority: 'NADRA', fields: [] },
      'Passport': { number: '9 characters', hint: 'Pakistani passport number.', authority: 'Directorate General of Immigration', fields: [] },
      'Driving Licence': { number: 'Licence number', hint: 'Provincial licence number.', authority: 'Provincial Excise & Taxation', fields: [] }
    }
  },
  'Bangladesh': {
    docs: {
      'NID Card': { number: '10 or 17 digits', hint: 'National ID number.', authority: 'Election Commission', fields: [] },
      'Passport': { number: '2 letters + 7 digits', hint: 'Bangladeshi passport number.', authority: 'Department of Immigration', fields: [] },
      'Driving Licence': { number: 'Licence number', hint: 'BRTA licence number.', authority: 'BRTA', fields: [] }
    }
  },
  'Sri Lanka': {
    docs: {
      'NIC': { number: '9 digits + V/X or 12 digits', hint: 'National Identity Card number.', authority: 'Department of Registration of Persons', fields: [] },
      'Passport': { number: '1 letter + 7 digits', hint: 'Sri Lankan passport number.', authority: 'Department of Immigration', fields: [] }
    }
  },
  'Nepal': {
    docs: {
      'National ID / Citizenship Card': { number: 'Citizenship or NID number', hint: 'Nepal citizenship certificate / NID.', authority: 'Department of National ID', fields: [] },
      'Passport': { number: 'Passport number', hint: 'Nepali passport number.', authority: 'Department of Passports', fields: [] }
    }
  },
  'Germany': {
    docs: {
      'Personalausweis (ID Card)': { number: '9 characters', hint: 'German identity card number.', authority: 'Bürgeramt / Federal Government', fields: [] },
      'Reisepass (Passport)': { number: '9 characters', hint: 'German passport number.', authority: 'Bundesdruckerei', fields: [] },
      'Führerschein (Driving Licence)': { number: 'Licence number', hint: 'EU-style driving licence.', authority: 'Führerscheinstelle', fields: [] }
    }
  },
  'France': {
    docs: {
      "Carte Nationale d'Identité": { number: 'ID number', hint: 'French national ID card.', authority: 'Préfecture', fields: [] },
      'Passeport (Passport)': { number: 'Passport number', hint: 'French passport.', authority: 'Mairie / Préfecture', fields: [] },
      'Permis de conduire': { number: 'Licence number', hint: 'French driving licence.', authority: 'ANTS', fields: [] }
    }
  },
  'Other country': {
    docs: {
      'National ID Card': { number: 'ID number', hint: 'Enter the number exactly as printed.', authority: 'Government authority', fields: [{ id:'idCountryName', label:'Country name', type:'text', placeholder:'e.g. Nigeria' }] },
      'Passport': { number: 'Passport number', hint: 'Enter the number exactly as printed.', authority: 'Passport authority', fields: [{ id:'idCountryName', label:'Country name', type:'text', placeholder:'e.g. Nigeria' }] },
      'Driving Licence': { number: 'Licence number', hint: 'Enter the number exactly as printed.', authority: 'Licensing authority', fields: [{ id:'idCountryName', label:'Country name', type:'text', placeholder:'e.g. Nigeria' }] },
      'Other official document': { number: 'Document number', hint: 'Only official identity documents.', authority: 'Issuing authority', fields: [{ id:'idCountryName', label:'Country name', type:'text', placeholder:'e.g. Nigeria' }] }
    }
  }
};
function idCountryList(){ return Object.keys(ID_COUNTRIES); }
function idDocSpec(country, type){
  const c=ID_COUNTRIES[country]||ID_COUNTRIES['Other country'];
  return c.docs[type] || c.docs[Object.keys(c.docs)[0]];
}
function onIdCountryChange(){
  const country=document.getElementById('idCountry').value;
  const docs=Object.keys((ID_COUNTRIES[country]||ID_COUNTRIES['Other country']).docs);
  const sel=document.getElementById('idType');
  sel.innerHTML=docs.map(d=>`<option>${esc(d)}</option>`).join('');
  onIdTypeChange();
}
function onIdTypeChange(){
  const country=document.getElementById('idCountry').value;
  const type=document.getElementById('idType').value;
  const spec=idDocSpec(country,type);
  document.getElementById('idTypeHint').textContent=spec.hint;
  document.getElementById('idNumberHint').textContent='Format: '+spec.number;
  document.getElementById('idNumber').placeholder=spec.number;
  const auth=document.getElementById('idAuthority');
  if(!auth.value) auth.value=spec.authority;
  document.getElementById('idAuthorityHint').textContent='Usually: '+spec.authority;
  document.getElementById('idExtraFields').innerHTML=(spec.fields||[]).map(f=>{
    if(f.type==='select'){
      return `<label class="field"><span>${esc(f.label)}</span><select id="${f.id}" class="select">${f.options.map(o=>`<option value="${esc(o)}">${esc(o||'Not specified')}</option>`).join('')}</select></label>`;
    }
    return `<label class="field"><span>${esc(f.label)}</span><input type="text" id="${f.id}" placeholder="${esc(f.placeholder||'')}"></label>`;
  }).join('');
}
async function onIdAutoFill(input){
  const f=input.files&&input.files[0];
  const hint=document.getElementById('idAutoHint');
  if(!f) return;
  // same file also becomes the attached document
  idDocFile=f;
  const prev=document.getElementById('idUploadPreview');
  if(prev){ prev.textContent=f.name+' • '+fmtSize(f.size); prev.classList.toggle('has-file',true); }
  const isPdf=/pdf/i.test(f.type)||/\.pdf$/i.test(f.name);
  if(!isPdf){ if(hint) hint.textContent='File attached — type the details below (they can\'t be read from a photo)'; return; }
  try{
    if(hint) hint.textContent='Reading your document\u2026';
    const txt=await vdPdfExtractText(f);
    const got=idExtractFromText(txt||'');
    let filled=0;
    if(got.type){
      const cs=document.getElementById('idCountry');
      if(got.country && cs && ID_COUNTRIES[got.country]){ cs.value=got.country; onIdCountryChange(); }
      const ts=document.getElementById('idType');
      if(ts && [...ts.options].some(o=>o.value===got.type||o.textContent===got.type)){ ts.value=got.type; onIdTypeChange(); filled++; }
    }
    const setIfEmpty=(id,val)=>{ const el=document.getElementById(id); if(el && val && !el.value.trim()){ el.value=val; filled++; } };
    setIfEmpty('idName',got.name); setIfEmpty('idNumber',got.number);
    setIfEmpty('idDob',got.dob); setIfEmpty('idExpiry',got.expiry);
    if(filled){ if(hint) hint.textContent='Filled '+filled+' field'+(filled>1?'s':'')+' from your document — check them before saving'; showToast('Form filled from your document \u2713','success'); }
    else { if(hint) hint.textContent='File attached — no readable details found, type them below'; }
  }catch(e){ if(hint) hint.textContent='File attached — could not read it, type the details below'; }
}
function idParseDate(str){
  const s=String(str||'').trim();
  let m=s.match(/^(\d{4})-(\d{2})-(\d{2})$/); if(m) return s;
  m=s.match(/^(\d{1,2})[\s\/\-.](\d{1,2})[\s\/\-.](\d{2,4})$/);
  if(m){ let y=m[3].length===2?('20'+m[3]):m[3]; return y+'-'+String(m[2]).padStart(2,'0')+'-'+String(m[1]).padStart(2,'0'); }
  m=s.match(/^(\d{1,2})[\s\-]([A-Za-z]{3,9})[\s\-](\d{2,4})$/);
  if(m){ const mo=['jan','feb','mar','apr','may','jun','jul','aug','sep','oct','nov','dec'].indexOf(m[2].slice(0,3).toLowerCase());
    if(mo>=0){ let y=m[3].length===2?('20'+m[3]):m[3]; return y+'-'+String(mo+1).padStart(2,'0')+'-'+String(m[1]).padStart(2,'0'); } }
  return '';
}
function idExtractFromText(text){
  const t=String(text||'').replace(/[\x00-\x1f]/g,' ');
  const out={};
  const typePats=[
    ['Aadhaar Card',/aadhaar|aadhar|uidai|unique identification/i, 'India'],
    ['PAN Card',/income tax|permanent account number|\bpan\b/i, 'India'],
    ['Passport',/passport|republic of india/i, 'India'],
    ['Driving Licence',/driving licen[cs]e|transport|\brto\b/i, 'India'],
    ['Voter ID (EPIC)',/election commission|voter|\bepic\b/i, 'India'],
    ['Ration Card',/ration card|food (security|supply)|public distribution/i, 'India'],
    ['Emirates ID',/emirates id|784-\d{4}-\d{7}-\d/i, 'United Arab Emirates'],
    ['Social Security Card',/social security|\bssn\b/i, 'United States'],
  ];
  for(const [typ,re,ctry] of typePats){ if(re.test(t)){ out.type=typ; out.country=ctry; break; } }
  const numPats=[
    ['Aadhaar Card',/\b\d{4}[\s-]?\d{4}[\s-]?\d{4}\b/],
    ['PAN Card',/\b[A-Z]{5}\d{4}[A-Z]\b/],
    ['Passport',/\b[A-HJ-NP-Z]\d{7}\b/],
    ['Driving Licence',/\b[A-Z]{2}\d{2}[ -]?\d{4}?\d{7}\b/],
    ['Voter ID (EPIC)',/\b[A-Z]{3}\d{7}\b/],
    ['Emirates ID',/\b784[\s-]?\d{4}[\s-]?\d{7}[\s-]?\d\b/],
  ];
  const tryList=out.type?numPats.filter(p=>p[0]===out.type):numPats;
  for(const [typ,re] of (tryList.length?tryList:numPats)){ const m=t.match(re); if(m){ out.number=m[0]; break; } }
  const datePat='(\\d{1,2}[\\s\\/\\-.]\\d{1,2}[\\s\\/\\-.]\\d{2,4}|\\d{1,2}[\\s\\-][A-Za-z]{3,9}[\\s\\-]\\d{2,4}|\\d{4}-\\d{2}-\\d{2})';
  const dm=t.match(new RegExp('(?:dob|date of birth|birth\\s*date|जन्म)[^\\d]{0,24}'+datePat,'i'));
  if(dm) out.dob=idParseDate(dm[1]);
  const em=t.match(new RegExp('(?:date of expiry|valid thru|valid until|valid up to|expiry|expires on|exp\\.?\\s*date)[^\\d]{0,24}'+datePat,'i'));
  if(em) out.expiry=idParseDate(em[1]);
  const nm=t.match(/(?:name of (?:the )?(?:holder|person)|holder'?s? name|\bname\b)[^A-Za-z]{0,6}([A-Z][A-Za-z.\s]{4,60}?)(?=\s*(?:dob|date of birth|gender|male|female|address|income|s\/o|d\/o|w\/o|son of|daughter of|\d{4}[\s-]?\d{4}|\b(?:year|blood|mobile|phone|signature)\b)|\n)/i);
  if(nm) out.name=nm[1].replace(/\s{2,}/g,' ').trim();
  return out;
}
function onIdDocPick(input){
  const f=input.files&&input.files[0];
  const prev=document.getElementById('idUploadPreview');
  if(!f){ idDocFile=null; prev.textContent='No file chosen'; prev.classList.remove('has-file'); return; }
  idDocFile=f;
  prev.textContent=f.name+' • '+fmtSize(f.size);
  prev.classList.toggle('has-file',true);
}
let idDocFile=null;
function looksLikeIdFileName(name){
  const n=(name||'').toLowerCase();
  return /aadhaar|aadhar|pan.?card|pan[_-]|passport|voter|epic|licen[cs]e|driving|ration|nid|cnic|emirates|personalausweis|carte|identity|id[_-]?card|id[_-]?proof|national.?id|ssn|sin.?card|medicare/.test(n);
}

function openIdModal(){
  document.getElementById('idModalTitle').textContent='Add ID Document';
  ['idEditId','idName','idNumber','idDob','idExpiry','idAuthority'].forEach(i=>{const el=document.getElementById(i);if(el){el.value='';el.disabled=false;}});
  const nx0=document.getElementById('idNoExpiry'); if(nx0) nx0.checked=false;
  const cs=document.getElementById('idCountry');
  if(cs && !cs.options.length){ cs.innerHTML=idCountryList().map(c=>`<option>${esc(c)}</option>`).join(''); }
  if(cs) cs.value='India';
  onIdCountryChange();
  idDocFile=null;
  const inp=document.getElementById('idDocInput'); if(inp) inp.value='';
  const prev=document.getElementById('idUploadPreview'); if(prev){ prev.textContent='No file chosen'; prev.classList.remove('has-file'); }
  const ai=document.getElementById('idAutoInput'); if(ai) ai.value='';
  const ah=document.getElementById('idAutoHint'); if(ah) ah.textContent='Pick your scan or PDF — the printed details fill the form. The same file becomes your attached document.';
  document.getElementById('idModal').style.display='grid';
}
function closeIdModal(){document.getElementById('idModal').style.display='none';}
async function saveId(e){
  if(e&&e.preventDefault)e.preventDefault();
  const editId=document.getElementById('idEditId').value;
  const country=document.getElementById('idCountry').value;
  const type=document.getElementById('idType').value;
  const spec=idDocSpec(country,type);
  // collect the extra fields defined for this document + country
  const extras={};
  (spec.fields||[]).forEach(f=>{ const el=document.getElementById(f.id); if(el && el.value!=='') extras[f.label]=el.value; });
  const data={
    country, type,
    name:document.getElementById('idName').value.trim(),
    number:document.getElementById('idNumber').value.trim(),
    dob:document.getElementById('idDob').value,
    expiry:document.getElementById('idExpiry').value,
    authority:document.getElementById('idAuthority').value.trim(),
    details:extras,
  };
  if(!data.name||!data.number) return showToast('Name and document number are required','error');
  try{
    let idRecordId=editId;
    if(editId) await api('/api/ids/'+editId,{method:'PUT',body:JSON.stringify(data)});
    else { const r=await api('/api/ids',{method:'POST',body:JSON.stringify(data)}); idRecordId=r.id&&r.id.id; }
    // upload the actual ID document file, linked to this ID record
    let uploadFailed=null, uploadMsg='', upRes=null;
    if(idDocFile){
      const fd=new FormData();
      fd.append('file',idDocFile);
      fd.append('category','idfile');
      fd.append('id_record',String(idRecordId||''));
      try{ upRes=await api('/api/files/upload',{method:'POST',body:fd}); }
      catch(err2){ uploadFailed=true; uploadMsg=err2.message||'upload failed'; }
    }
    cache.ids=await api('/api/ids').then(x=>x.ids).catch(()=>[]);
    await refreshAll();
    closeIdModal();await renderIds();updateBadges();
    if(uploadFailed){
      // the ID details were saved, but the file did not upload — say so clearly
      beep('error');
      showToast('ID saved but the document file failed to upload — '+uploadMsg,'error');
    } else {
      beep('ok');
      if(idDocFile && upRes && upRes.idOk===false) showToast((editId?'ID updated':'ID saved')+' — document attached, but the content checks did NOT pass (status: ⚠ Unverified)','error');
      else if(idDocFile) showToast((editId?'ID updated ✓':'ID saved ✓')+' — document verified ✓','success');
      else showToast((editId?'ID updated ✓':'ID saved ✓')+' — attach the document file to verify it','info');
    }
  }catch(ex){showToast(ex.message,'error');}
}
function editId(id){
  const doc=cache.ids.find(x=>x.id===id);if(!doc)return;
  openIdModal();document.getElementById('idModalTitle').textContent='Edit ID Document';
  const cs=document.getElementById('idCountry');
  const country=doc.country||'India';
  if(cs && ID_COUNTRIES[country]){ cs.value=country; onIdCountryChange(); }
  const ts=document.getElementById('idType');
  if(ts && [...ts.options].some(o=>o.value===doc.type||o.textContent===doc.type)){ ts.value=doc.type; onIdTypeChange(); }
  document.getElementById('idEditId').value=doc.id;
  document.getElementById('idName').value=doc.name;document.getElementById('idNumber').value=doc.number;
  document.getElementById('idDob').value=doc.dob||'';document.getElementById('idExpiry').value=doc.expiry||'';
  const nx=document.getElementById('idNoExpiry');
  if(nx){ nx.checked=!doc.expiry; document.getElementById('idExpiry').disabled=!doc.expiry; }
  document.getElementById('idAuthority').value=doc.authority||'';
}
async function deleteId(id){if(!confirm('Delete this ID from wallet?'))return;await api('/api/ids/'+id,{method:'DELETE'});cache.ids=await api('/api/ids').then(x=>x.ids).catch(()=>[]);await renderIds();updateBadges();showToast('ID deleted','info');}
async function viewId(id){
  const doc=cache.ids.find(x=>x.id===id);if(!doc)return;
  const fileRec = doc.id_file_id ? (cache.filesAll||[]).find(f=>f.id===doc.id_file_id) : null;
  const extras = doc.details && typeof doc.details==='object' ? Object.entries(doc.details) : [];
  const status = doc.verified
    ? `<div class="verify-ok"><b>✓ Verified</b><span>Content checks passed — like DigiLocker, the document itself was inspected.</span></div>`
    : `<div class="verify-bad"><b>⚠ Not verified</b><span>${esc((doc.verifyNotes||['No ID document file attached — add one so the ID can be verified.']).join(' · '))}</span></div>`;
  const checksHtml=(doc.verifyChecks&&doc.verifyChecks.length)
    ? `<div class="verify-checks"><div class="vc-head">Verification checks</div>${doc.verifyChecks.map(c=>`<div class="vc-row ${c.ok?'vc-ok':'vc-bad'}"><span>${c.ok?'✓':'✗'}</span><div><b>${esc(c.label)}</b><small>${esc(c.detail||'')}</small></div></div>`).join('')}</div>`
    : '';
  const body = `
    ${status}
    ${checksHtml}
    <div class="id-view-doc" id="idViewDoc">
      ${doc.id_file_id ? `<img data-vdimg="${doc.id_file_id}" alt="ID document"><div class="id-view-doc-actions"><button class="btn-outline" onclick="previewFile(${doc.id_file_id})">◉ Open full size</button><button class="btn-outline" onclick="downloadFile(${doc.id_file_id})">↓ Download</button></div>` : `<div class="id-view-nodoc">▭<p>No ID document file attached</p><button class="btn-outline" onclick="closeIdView();editId(${doc.id})">＋ Attach document file</button></div>`}
    </div>
    <div class="id-card" style="margin:16px 0"><div class="id-top"><span class="id-type">${esc(doc.country||'')} · ${esc(doc.type)}</span><span class="id-chip">▭</span></div><div class="id-name">${esc(doc.name)}</div><div class="id-number">${esc(doc.number)}</div></div>
    <div class="detail-list">
      <div><span>Country</span><b>${esc(doc.country||'—')}</b></div>
      <div><span>Document Type</span><b>${esc(doc.type)}</b></div>
      <div><span>Full Name</span><b>${esc(doc.name)}</b></div>
      <div><span>Number</span><b>${esc(doc.number)}</b></div>
      <div><span>Date of Birth</span><b>${esc(doc.dob||'—')}</b></div>
      <div><span>Expiry</span><b>${esc(doc.expiry||'Lifetime / —')}</b></div>
      <div><span>Issuing Authority</span><b>${esc(doc.authority||'—')}</b></div>
      ${extras.map(([k,v])=>`<div><span>${esc(k)}</span><b>${esc(String(v))}</b></div>`).join('')}
      ${fileRec?`<div><span>Attached file</span><b>${esc(fileRec.name)} • ${fmtSize(fileRec.size)}</b></div>`:''}
    </div>`;
  document.getElementById('idViewBody').innerHTML=body;
  document.getElementById('idViewModal').style.display='grid';
  hydrateImages(document.getElementById('idViewDoc'));
}
function closeIdView(){ document.getElementById('idViewModal').style.display='none'; }

/* ---------- AI ASSISTANT (Black & White) ---------- */
function toggleAI(force){
  const chat=document.getElementById('aiChat');
  const show=force===true?true:(force===false?false:chat.style.display==='none');
  chat.style.display=show?'flex':'none';
  if(show)document.getElementById('aiText').focus();
}
function aiWelcome(){
  const box=document.getElementById('aiMessages');
  if(box.children.length)return;
  aiBot('Hey there 👋 I\'m <b>Vault AI</b>, your file helper.<br><br>You can just tell me what you need in your own words — for example:<br>• <i>“tidy up my files”</i><br>• <i>“find my passport scan”</i><br>• <i>“share my resume”</i><br>• <i>“how much space am I using?”</i><br><br>What would you like to do?');
}
function aiBot(html){const box=document.getElementById('aiMessages');const d=document.createElement('div');d.className='ai-msg bot';d.innerHTML=html;box.appendChild(d);box.scrollTop=box.scrollHeight;return d;}
function aiUser(text){const box=document.getElementById('aiMessages');const d=document.createElement('div');d.className='ai-msg user';d.textContent=text;box.appendChild(d);box.scrollTop=box.scrollHeight;}
function aiAsk(q){document.getElementById('aiText').value=q;aiSend(null,q);}
function aiSend(e,preset){
  if(e)e.preventDefault();
  const input=document.getElementById('aiText');
  const text=(preset||input.value).trim();
  if(!text)return;
  aiUser(text);input.value='';
  const think=aiBot('✦ thinking...');
  setTimeout(async()=>{
    const reply=await aiRespond(text.toLowerCase());
    think.innerHTML=reply;
    document.getElementById('aiMessages').scrollTop=document.getElementById('aiMessages').scrollHeight;
  },450);
}
function aiFileList(list, title){
  if(!list.length)return '<b>'+esc(title)+':</b> none found.';
  return '<b>'+esc(title)+' ('+list.length+'):</b><ul>'+list.slice(0,8).map(f=>'<li>'+esc(f.name)+' — '+fmtSize(f.size)+'</li>').join('')+'</ul>'+(list.length>8?'<span class="muted">…and '+(list.length-8)+' more. Open the section to see all.</span>':'');
}
function aiFindFile(files, q){
  const stop=['star','favourite','favorite','delete','trash','remove','share','download','open','show','move','to','private','vault','the','my','file','please','it'];
  const words=q.split(/\s+/).filter(w=>w.length>2&&!stop.includes(w));
  if(!words.length)return null;
  let best=null,bestScore=0;
  files.forEach(f=>{
    const n=f.name.toLowerCase();let score=0;
    words.forEach(w=>{if(n.includes(w))score+=w.length;});
    if(score>bestScore){bestScore=score;best=f;}
  });
  return bestScore>2?best:null;
}
async function aiRespond(q){
  const {files}=await api('/api/files?view=all').catch(()=>({files:[]}));
  const c=cache.cloud||{used:0,pct:0,enabled:true};
  const target=aiFindFile(files,q);

  /* --- ACTIONS on a specific file --- */
  if((q.includes('star')||q.includes('favourite')||q.includes('favorite'))&&target){
    await api('/api/files/'+target.id,{method:'PATCH',body:JSON.stringify({starred:true})}).catch(()=>{});
    await refreshAll();
    return '★ Done! <b>'+esc(target.name)+'</b> is now starred. Find it in <b>Starred</b>.';
  }
  if((q.includes('delete')||q.includes('trash')||q.includes('remove'))&&target){
    await api('/api/files/'+target.id,{method:'PATCH',body:JSON.stringify({trashed:true})}).catch(()=>{});
    await refreshAll();
    return '⌫ Done! <b>'+esc(target.name)+'</b> moved to Trash. You can restore it from <b>Trash</b> anytime.';
  }
  if(q.includes('private')&&q.includes('move')&&target){
    await api('/api/files/'+target.id,{method:'PATCH',body:JSON.stringify({isPrivate:true})}).catch(()=>{});
    await refreshAll();
    return '⬣ Done! <b>'+esc(target.name)+'</b> moved to your <b>Private Vault</b> (PIN-protected).';
  }
  if(q.includes('share')&&target){
    openShare(target.id);
    return '↗ Opening the share dialog for <b>'+esc(target.name)+'</b> — copy the link to send it to anyone.';
  }
  if(q.includes('download')&&target){
    downloadFile(target.id);
    return '↓ Downloading <b>'+esc(target.name)+'</b> for you.';
  }
  if((q.includes('open')||q.includes('show')||q.includes('preview'))&&target){
    previewFile(target.id);
    return '◉ Opening <b>'+esc(target.name)+'</b> for you.';
  }

  /* --- ORGANISE / VERIFY / SYNC --- */
  if(q.includes('organise')||q.includes('organize')||q.includes('sort')||q.includes('tidy')||q.includes('clean')){
    await smartOrganise();
    return '<b>✦ Done!</b> Your files are sorted by type &amp; name.<br>Screenshots → Screenshots, PDFs → Documents, installers → Downloads, ID scans → ID Files.<br><br>Check <b>My Files</b> to see the result.';
  }
  if(q.includes('verify')||q.includes('check')||q.includes('scan')){
    await verifyAllFiles();
    return '<b>✓ Verification done!</b> Every file was checked automatically — checksum, type &amp; duplicates.<br><br>See the <b>File Verification</b> panel on your dashboard for the report.';
  }
  if(q.includes('sync')){
    await syncNow(true);
    return '☁ Sync complete! Your files are saved to the cloud.';
  }

  /* --- FIND / LIST --- */
  if(q.includes('screenshot'))return aiFileList(files.filter(f=>f.category==='screenshot'),'◎ Screenshots');
  if(q.includes('video'))return aiFileList(files.filter(f=>f.type==='video'),'▶ Videos');
  if(q.includes('id file')||q.includes('idfile'))return aiFileList(files.filter(f=>f.category==='idfile'),'🪪 ID Files');
  if(q.includes('download'))return aiFileList(files.filter(f=>f.category==='download'),'↓ Downloads');
  if(q.includes('image')||q.includes('photo'))return aiFileList(files.filter(f=>f.type==='image'),'▣ Images');
  if(q.includes('pdf')||q.includes('document'))return aiFileList(files.filter(f=>f.type==='document'),'▭ Documents');
  if(q.includes('starred')||q.includes('favourite')||q.includes('favorite'))return aiFileList(files.filter(f=>f.starred),'★ Starred');
  if(q.includes('recent')||q.includes('latest'))return aiFileList([...files].sort((a,b)=>b.createdAt-a.createdAt),'↻ Recent files');
  if(q.includes('largest')||q.includes('biggest'))return aiFileList([...files].sort((a,b)=>b.size-a.size),'▦ Largest files');
  if(q.includes('private')||q.includes('vault'))return aiFileList(files.filter(f=>f.isPrivate),'⬣ Private Vault');
  if(q.includes('duplicate')){
    const dups=findDuplicates(files);
    return dups.length?aiFileList(dups,'▦ Possible duplicates'):'<b>▦ No duplicates found.</b> Your vault is clean!';
  }
  if(q.includes('storage')||q.includes('how much')||q.includes('cloud')||q.includes('space')||q.includes('used')){
    return '<b>☁ Cloud Storage Summary</b><br>• Used: <b>'+fmtSize(c.used)+'</b> of '+quotaLabel()+' ('+c.pct+'%)<br>• Free: <b>'+fmtSize(Math.max(0,quotaLimit()-c.used))+'</b><br>• Total files: <b>'+files.length+'</b><br>• Sync status: <b>'+(c.enabled?'ON ✓':'OFF')+'</b><br><br>Open <b>Cloud Sync</b> for the full meter &amp; breakdown.';
  }
  if(q.includes('aadhaar')||q.includes('pan')||q.includes('passport')||q.includes('licence')||q.includes('license')||q.includes('voter')||q.includes('id wallet')||q.includes('my id')){
    const ids=cache.ids;
    return ids.length?('<b>▭ Your ID Wallet has '+ids.length+' ID(s):</b><ul>'+ids.map(i=>'<li>'+esc(i.type)+' — '+esc(i.number)+'</li>').join('')+'</ul><br>Open <b>ID Wallet</b> to view (PIN required).'):'No IDs saved yet. Add one from the <b>ID Wallet</b> page.';
  }
  if(q.includes('share')||q.includes('send')){
    return '<b>↗ Sharing files:</b><br>1. Go to <b>My Files</b><br>2. Click <b>Share</b> on any file (or ask me: "share Resume")<br>3. Copy the link &amp; send it to anyone<br>4. Manage links in <b>Shared by Me</b><br><br>Files shared <b>with you</b> appear in <b>Received</b>.';
  }
  if(q.includes('help')||q.includes('what can you')||q.includes('commands')){
    return 'Here\'s what I can help with 😊<br><br><b>Organising</b><br>• <i>“tidy up my files”</i> — I\'ll sort everything<br>• <i>“check my files”</i> — verify and spot duplicates<br><br><b>Finding things</b><br>• <i>“find videos / screenshots / PDFs”</i><br>• <i>“show my biggest files”</i><br><br><b>Acting on a file</b><br>• <i>“star my resume”</i>, <i>“delete the invoice”</i><br>• <i>“share my report”</i>, <i>“download notes”</i><br><br><b>Other</b><br>• <i>“how much space am I using?”</i><br>• <i>“show my IDs”</i><br><br>Just say it naturally — I\'ll figure it out.';
  }
  if(q.includes('hello')||q.includes('hi ')||q.trim()==='hi'||q.includes('hey')||q.includes('namaste')){
    return 'Hello! 👋 Lovely to see you. What shall we do with your files today? You can say <i>“tidy up”</i>, <i>“find videos”</i>, or just tell me a file name.';
  }
  if(q.includes('thank'))return 'Anytime! 😊 I\'m right here if you need me.';
  if(q.includes('who are you')||q.includes('your name'))return 'I\'m <b>Vault AI</b> — your black & white smart helper inside VaultDrive. I organise, verify, find and manage your files.';

  /* --- FALLBACK: notify clearly --- */
  return 'Hmm, I\'m not sure how to help with that one yet 🙈<br><br>I\'m best at things like:<br>• <i>“tidy up my files”</i><br>• <i>“find screenshots”</i><br>• <i>“star my resume”</i> / <i>“delete an invoice”</i><br>• <i>“how much storage am I using?”</i><br><br>Try saying it a different way, or ask <i>“what can you do?”</i>';
}

/* ---------- INIT ---------- */
async function boot(){
  const theme=Store.get('vaultdrive_theme');
  if(theme==='dark')setTheme('dark');
  // A share link always wins: show the public file page, not the app
  if(currentShareToken()){ const shown=await renderPublicShare(); if(shown) return; }
  try{
    const data=await api('/api/me');
    currentUser=data.user;
    await enterApp();
  }catch(e){
    document.getElementById('authScreen').style.display='flex';
    document.getElementById('appShell').style.display='none';
  }
}
(async function init(){ installBackButtons(); await boot(); })();
document.addEventListener('keydown',e=>{
  if(e.key==='Escape'){
    const open=[...document.querySelectorAll('.modal-overlay')].filter(m=>m.style.display&&m.style.display!=='none');
    if(open.length){open[open.length-1].style.display='none';return;}
  }
  if((e.metaKey||e.ctrlKey)&&e.key.toLowerCase()==='k'){e.preventDefault();document.getElementById('globalSearch')?.focus();}
  if(e.key==='Escape'){closeUploadModal();closePreview();closeIdModal();closeShare();toggleAI(false);}
});
