(function(){
if (window.__appblockerInit) return;
window.__appblockerInit = true;

const api = window.api;
let state = { lists: [], strict: {}, adultStrict: {}, webFilter: {}, appFilter: {} };
let editing = null;      // list being edited (a copy)
let editorSnapshot = ''; // form state when the editor opened / last saved
let globalCfg = null;    // renderer-held unlock config for the global strict

const DAYS = ['S','M','T','W','T','F','S']; // 0=Sun..6=Sat

function $(id){ return document.getElementById(id); }
function uuid(){ return 'xxxxxxxx'.replace(/x/g,()=>((Math.random()*16)|0).toString(16)) + Date.now().toString(16); }
function defaultRange(){ return { days:[1,2,3,4,5], start:'09:00', end:'17:00' }; }

async function refresh() {
  state = await api.getState();
  renderLists();
  renderGlobalStrict();
  renderFilter();
  renderExtStatus();
  $('startupToggle').checked = state.launchOnStartup !== false;
  $('enforcementToggle').checked = state.strictBrowserEnforcement !== false;
  renderExtEnabled();
  const err = state.lastError;
  const bar = $('errorBar');
  if (err) { bar.textContent = err; bar.classList.remove('hidden'); } else bar.classList.add('hidden');
  if (editing) renderListStrict();
  renderConsent();
  if (typeof renderBlKey === 'function') renderBlKey();
  if (typeof renderAdminLockdown === 'function') renderAdminLockdown();
  if (typeof renderWeekly === 'function') renderWeekly();
  if (typeof renderFrozen === 'function') renderFrozen();
}

// ---- First-run consent gate ----
function renderConsent(){
  const m=$('consentModal'); if(!m) return;
  if(state.consentAccepted===false) m.classList.remove('hidden'); else m.classList.add('hidden');
}
if($('consentCheck')) $('consentCheck').onchange=(e)=>{ $('consentAgree').disabled=!e.target.checked; };
if($('consentAgree')) $('consentAgree').onclick=async()=>{
  state=await api.acceptConsent(); $('consentModal').classList.add('hidden');
  // First run: if this account is an admin and lockdown isn't set up, walk them through it now.
  try{
    if(api.adminInfo){
      const info=await api.adminInfo();
      if(info && info.supported && !info.done && typeof openLockdownWizard==='function'){ openLockdownWizard(); }
    }
  }catch{}
};

// Does the config have any website blocking that NEEDS the browser extension?
function needsExtension() {
  const anyListSite = (state.lists || []).some(l => l.enabled && (l.websites || []).length > 0);
  const webOn = state.webFilter && state.webFilter.enabled;
  return anyListSite || webOn;
}

const BROWSER_LABEL = {
  chrome: 'Chrome', edge: 'Edge', brave: 'Brave', vivaldi: 'Vivaldi',
  opera: 'Opera', firefox: 'Firefox', chromium: 'Chromium'
};
// Extension is treated as "alive" in a browser up to this age (matches the app's
// STALE_MS); older than this and that browser is on track to be closed.
const EXT_STALE_MS = 180000;

function agoText(ms) {
  if (ms < 2000) return 'just now';
  const s = Math.round(ms / 1000);
  if (s < 90) return s + 's ago';
  const m = Math.round(s / 60);
  if (m < 90) return m + ' min ago';
  return Math.round(m / 60) + ' hr ago';
}

// ---- When will a lock unlock? (human-readable timing for each method) ----
function toMinHM(hhmm){ const [h,m]=String(hhmm).split(':').map(Number); return (h||0)*60+(m||0); }
function rangeActiveAt(r,d){
  const day=d.getDay(), prev=(day+6)%7, now=d.getHours()*60+d.getMinutes();
  const s=toMinHM(r.start), e=toMinHM(r.end), days=r.days||[];
  if(s===e) return days.includes(day);
  if(s<e) return days.includes(day)&&now>=s&&now<e;
  return (days.includes(day)&&now>=s)||(days.includes(prev)&&now<e);
}
function anyRangeActive(ranges,d){ return (ranges||[]).some(r=>rangeActiveAt(r,d)); }
function nextFreeTime(ranges){
  const d=new Date(); d.setSeconds(0,0);
  for(let i=0;i<7*24*60;i++){ if(!anyRangeActive(ranges,d)) return new Date(d); d.setMinutes(d.getMinutes()+1); }
  return null;
}
function fmtWhen(d){
  const now=new Date();
  const t=d.toLocaleTimeString([], {hour:'numeric', minute:'2-digit'});
  if(d.toDateString()===now.toDateString()) return 'today '+t;
  const tm=new Date(now); tm.setDate(now.getDate()+1);
  if(d.toDateString()===tm.toDateString()) return 'tomorrow '+t;
  return d.toLocaleDateString([], {weekday:'short'})+' '+t;
}
function fmtDur(sec){
  sec=Math.round(sec||0);
  if(sec<60) return sec+'s';
  const m=Math.round(sec/60); if(m<60) return m+' min';
  const h=Math.floor(m/60), mm=m%60; return h+'h'+(mm?(' '+mm+'m'):'');
}
function fmtLeft(ms){ const s=Math.max(0,Math.round(ms/1000)); return fmtDur(s)+' left'; }
// Weekly-window helpers (mirror shared/weekly.js) for showing the unlock time.
function withinWeekly(w){
  if(!w||!w.enabled) return false;
  const MIN=7*24*60, now=new Date();
  const t=now.getDay()*1440+now.getHours()*60+now.getMinutes();
  const [h,m]=String(w.start||'03:00').split(':').map(Number);
  const s=(w.day||0)*1440+(h||0)*60+(m||0), e=s+Math.max(1,Number(w.minutes)||1);
  return e<=MIN ? (t>=s&&t<e) : (t>=s||t<(e-MIN));
}
function nextWeeklyStart(w){
  const [h,m]=String(w.start||'03:00').split(':').map(Number);
  const now=new Date(), d=new Date(now);
  d.setDate(now.getDate()+((((w.day||0)-now.getDay())+7)%7));
  d.setHours(h||0,m||0,0,0);
  if(d.getTime()<=now.getTime()) d.setDate(d.getDate()+7);
  return d;
}
// One clear "when does it unlock" line for a locked Strict Mode.
function unlockWhenText(st){
  const w=state.weeklyWindow;
  if(w && w.enabled){
    return withinWeekly(w)
      ? '🔓 Unlockable now — your weekly window is open.'
      : '🔒 Unlocks '+fmtWhen(nextWeeklyStart(w))+' (weekly window).';
  }
  const t=lockTiming(st);
  return t ? ('🔒 '+t) : '';
}
// Returns e.g. "unlocks today 3:45 PM (12 min left)" for a locked lock, or '' if
// it opens instantly / needs only a password.
function lockTiming(lk){
  if(!lk) return '';
  const m=lk.methods||[]; const now=Date.now(); const out=[];
  if(m.includes('timer') && (lk.waitMinutes||0)>0){
    const ua=(lk.activatedAt||0)+lk.waitMinutes*60000;
    out.push(now<ua?('timer unlocks '+fmtWhen(new Date(ua))+' ('+fmtLeft(ua-now)+')'):'timer done — press Unlock');
  }
  if(m.includes('cooldown') && (lk.cooldownSeconds||0)>0){
    if(lk.cooldownStartedAt){ const ua=lk.cooldownStartedAt+lk.cooldownSeconds*1000;
      out.push(now<ua?('cooldown unlocks '+fmtWhen(new Date(ua))+' ('+fmtLeft(ua-now)+')'):'cooldown done — press Unlock'); }
    else out.push('press Unlock to start a '+fmtDur(lk.cooldownSeconds)+' cooldown');
  }
  if(m.includes('schedule')){
    const ranges=lk.ranges||[];
    if(!ranges.length) out.push('unlockable now');
    else if(!anyRangeActive(ranges,new Date())) out.push('unlockable now (outside your schedule)');
    else { const f=nextFreeTime(ranges); out.push(f?('unlockable '+fmtWhen(f)):'no free time in your schedule'); }
  }
  if(m.includes('password')) out.push('needs password');
  return out.join(' · ');
}

function renderExtStatus() {
  const connected = !!state.extConnected;
  const line = $('extStatusLine');
  if (line) {
    line.textContent = connected ? '✅ Extension connected and enforcing.' : '⚠ Extension NOT detected.';
    line.style.color = connected ? '#36c17a' : '#e5a53b';
  }

  // Per-browser last-seen. Explains why a browser (e.g. Brave) closed: its
  // extension stopped checking in, so the app closed it to stop the bypass.
  const box = $('extPerBrowser');
  if (box) {
    const beats = state.extBeats || {};
    const ids = Object.keys(beats).sort((a, b) => beats[a] - beats[b]);
    if (!ids.length) {
      box.innerHTML = connected
        ? '<span class="muted">Connected. Per-browser details appear once the updated extension is in use (the current Web Store version doesn\'t report which browser). No browser will be closed while it\'s connected.</span>'
        : '<span class="muted">No browser has connected the extension yet.</span>';
    } else {
      box.innerHTML = ids.map(id => {
        const ms = beats[id];
        const live = ms < EXT_STALE_MS;
        const label = BROWSER_LABEL[id] || (id.charAt(0).toUpperCase() + id.slice(1));
        const dot = live ? '#36c17a' : '#e5a53b';
        const note = live ? '' : ' — not checking in; will be closed';
        return `<div class="ext-row"><span class="ext-dot" style="background:${dot}"></span>` +
          `<b>${label}</b><span class="muted">last seen ${agoText(ms)}${note}</span></div>`;
      }).join('');
    }
  }
  const banner = $('extBanner');
  if (!banner) return;
  if (needsExtension() && !connected) {
    banner.textContent = '⚠ Browser extension not installed — websites won\'t block until you install it once (Settings → Browser extension → Load unpacked).';
    banner.classList.remove('hidden');
  } else {
    banner.classList.add('hidden');
  }
}

// ---- Tabs ----
document.querySelectorAll('.tab').forEach(t => t.onclick = () => {
  document.querySelectorAll('.tab').forEach(x => x.classList.remove('active'));
  document.querySelectorAll('.panel').forEach(x => x.classList.remove('active'));
  t.classList.add('active');
  $(t.dataset.tab).classList.add('active');
});

// ---- Shared range editor ----
function buildRangeCard(ranges, idx, onChange){
  const r = ranges[idx];
  const c = document.createElement('div'); c.className='range-card';
  const days = document.createElement('div'); days.className='days';
  DAYS.forEach((letter,dayIdx)=>{
    const el=document.createElement('div');
    el.className='day'+((r.days||[]).includes(dayIdx)?' on':'');
    el.textContent=letter;
    el.onclick=()=>{ r.days=r.days||[]; const i=r.days.indexOf(dayIdx); if(i>=0)r.days.splice(i,1); else r.days.push(dayIdx); onChange(); };
    days.appendChild(el);
  });
  c.appendChild(days);
  // Quick "every day" / "no days" for the day picker.
  const dayActs=document.createElement('div'); dayActs.className='pick-actions';
  const allD=document.createElement('button'); allD.className='btn-outline small'; allD.textContent='Every day';
  allD.onclick=()=>{ r.days=[0,1,2,3,4,5,6]; onChange(); };
  const noD=document.createElement('button'); noD.className='btn-outline small'; noD.textContent='Clear days';
  noD.onclick=()=>{ r.days=[]; onChange(); };
  dayActs.appendChild(allD); dayActs.appendChild(noD); c.appendChild(dayActs);
  const times=document.createElement('div'); times.className='times';
  const from=document.createElement('input'); from.type='time'; from.value=r.start; from.onchange=()=>{r.start=from.value;};
  const to=document.createElement('input'); to.type='time'; to.value=r.end; to.onchange=()=>{r.end=to.value;};
  times.appendChild(from); times.appendChild(to); c.appendChild(times);
  if(ranges.length>1){
    const rm=document.createElement('button'); rm.className='btn-outline small'; rm.textContent='Remove';
    rm.onclick=()=>{ ranges.splice(idx,1); onChange(); }; c.appendChild(rm);
  }
  return c;
}
function renderRangesInto(box, ranges, onChange){
  box.innerHTML='';
  ranges.forEach((_,idx)=> box.appendChild(buildRangeCard(ranges, idx, onChange)));
}

// ---- Lists ----
function activeNow(list){
  if(!list.enabled) return false;
  if(!list.scheduleEnabled) return true;
  const d=new Date(), day=d.getDay(), now=d.getHours()*60+d.getMinutes(), prev=(day+6)%7;
  return (list.ranges||[]).some(r=>{
    const [sh,sm]=r.start.split(':').map(Number), [eh,em]=r.end.split(':').map(Number);
    const s=sh*60+sm, e=eh*60+em, days=r.days||[];
    if(s===e) return days.includes(day);
    if(s<e) return days.includes(day)&&now>=s&&now<e;
    return (days.includes(day)&&now>=s)||(days.includes(prev)&&now<e);
  });
}
function lockedList(l){ return !!(state.strict&&state.strict.enabled); }

function renderLists() {
  const wrap=$('lists'); wrap.innerHTML='';
  const lists=state.lists||[];
  $('emptyLists').classList.toggle('hidden', lists.length>0);
  let activeCount=0;
  for(const l of lists){
    if(activeNow(l)) activeCount++;
    const card=document.createElement('div'); card.className='list-card';
    const sites=(l.websites||[]).length, apps=(l.apps||[]).length;
    let status='<span class="status-off">Off</span>';
    if(l.enabled && activeNow(l)) status='<span class="status-on">● Blocking now</span>';
    else if(l.enabled) status='<span class="status-sched">Scheduled - not active now</span>';
    const lockBadge = '';
    card.innerHTML=`<div class="grow">
        <div class="name"></div>
        <div class="sub">${apps} app(s) · ${sites} site(s)${l.scheduleEnabled?' · scheduled':''}${lockBadge}</div>
        <div style="margin-top:6px">${status}</div>
      </div>`;
    card.querySelector('.name').textContent=l.name||'Untitled list';
    const tgl=document.createElement('input'); tgl.type='checkbox'; tgl.checked=!!l.enabled;
    tgl.onclick=async(e)=>{ e.stopPropagation(); const r=await api.toggleList(l.id,tgl.checked); if(r.error){alert(r.error);tgl.checked=!tgl.checked;} else {state=r;renderLists();} };
    card.appendChild(tgl);
    card.onclick=()=>openEditor(l);
    wrap.appendChild(card);
  }
  $('statusChip').textContent=`${activeCount} active`;
}

// ---- List editor ----
function openEditor(list){
  editing = list ? JSON.parse(JSON.stringify(list))
                 : { id:uuid(), name:'', enabled:true, apps:[], websites:[], scheduleEnabled:false, ranges:[defaultRange()] };
  $('editorTitle').textContent=list?'Edit block list':'New block list';
  $('listName').value=editing.name||'';
  $('listSites').value=(editing.websites||[]).join('\n');
  if($('listExceptions')) $('listExceptions').value=(editing.exceptions||[]).join('\n');
  $('listApps').value=(editing.apps||[]).join('\n');
  $('schedEnabled').checked=!!editing.scheduleEnabled;
  $('schedBox').classList.toggle('hidden', !editing.scheduleEnabled);
  $('deleteList').classList.toggle('hidden', !list || lockedList(editing));
  $('runningApps').classList.add('hidden');
  if(!editing.ranges||!editing.ranges.length) editing.ranges=[defaultRange()];
  renderEditorRanges();
  renderListStrict();
  $('editor').classList.remove('hidden');
  editorSnapshot=editorFormState();
}
// A stable string of everything the editor can change, to detect unsaved edits.
function editorFormState(){
  if(!editing) return '';
  return JSON.stringify({
    name:($('listName').value||'').trim(),
    websites:$('listSites').value.split('\n').map(s=>s.trim()).filter(Boolean),
    exceptions:($('listExceptions')?$('listExceptions').value:'').split('\n').map(s=>s.trim()).filter(Boolean),
    apps:$('listApps').value.split('\n').map(s=>s.trim()).filter(Boolean),
    scheduleEnabled:$('schedEnabled').checked,
    ranges:editing.ranges||[]
  });
}
function reallyCloseEditor(){ $('editor').classList.add('hidden'); editing=null; }
async function closeEditor(){
  if(editing && editorFormState()!==editorSnapshot){
    const ok=window.confirm('You have unsaved changes to this list.\n\nOK = Save and close\nCancel = Discard changes');
    if(ok){ if(!(await doEditorSave())) return; } // save failed (e.g. 24/7 schedule) -> stay open
  }
  reallyCloseEditor();
}
function renderEditorRanges(){ renderRangesInto($('ranges'), editing.ranges, renderEditorRanges); }

function liveList(){ return (state.lists||[]).find(l=>editing && l.id===editing.id); }

// Per-list locks were removed in favour of one central Strict Mode (Strict tab).
function renderListStrict(){}

$('newListBtn').onclick=()=>openEditor(null);
$('editorClose').onclick=closeEditor;
$('schedEnabled').onchange=(e)=>{ editing.scheduleEnabled=e.target.checked; if(!editing.ranges||!editing.ranges.length)editing.ranges=[defaultRange()]; $('schedBox').classList.toggle('hidden',!e.target.checked); renderEditorRanges(); };
$('addRange').onclick=()=>{ editing.ranges.push(defaultRange()); renderEditorRanges(); };
$('deleteList').onclick=async()=>{ const r=await api.deleteList(editing.id); if(r.error)alert(r.error); else {state=r;reallyCloseEditor();renderLists();} };
$('saveList').onclick=()=>doEditorSave();
async function doEditorSave(){
  editing.name=$('listName').value.trim()||'Block list';
  editing.websites=$('listSites').value.split('\n').map(s=>s.trim()).filter(Boolean);
  editing.exceptions=($('listExceptions')?$('listExceptions').value:'').split('\n').map(s=>s.trim()).filter(Boolean);
  editing.apps=$('listApps').value.split('\n').map(s=>s.trim()).filter(Boolean);
  editing.scheduleEnabled=$('schedEnabled').checked;
  if(!editing.websites.length && !editing.apps.length){ alert('Add at least one app or website.'); return false; }
  const r=await api.saveList(editing);
  if(r.error){ alert(r.error); return false; }
  state=r; editorSnapshot=editorFormState(); renderLists(); renderListStrict();
  return true;
}
// ---- Shared app picker (scroll + tick installed apps) ----
// Used by the block-list editor and the app allow-list, so neither needs the
// user to type executable names by hand.
let picker = { target:null, apps:[], selected:new Set(), manual:[], onSave:null };

// onSave(list): if given, the button SAVES right away ("Save selected")
// instead of only filling in the box.
function openAppPicker(targetId, title, sub, onSave){
  const ta=$(targetId);
  picker.target=ta; picker.onSave=onSave||null;
  $('appPickerSave').textContent=onSave?'Save selected':'Add selected';
  const lines=ta.value.split('\n').map(s=>s.trim()).filter(Boolean);
  picker.selected=new Set(lines.map(s=>s.toLowerCase()));
  picker.apps=[]; picker.manual=lines;
  $('appPickerTitle').textContent=title||'Choose apps';
  $('appPickerSub').textContent=sub||'Tick the apps you want. Scroll or search to find them.';
  $('appPickerSearch').value='';
  $('appPickerList').innerHTML='<p class="muted">Loading your apps…</p>';
  $('appPicker').classList.remove('hidden');
  updatePickerCount();
  api.listInstalledApps().then(apps=>{
    picker.apps=apps||[];
    const catalog=new Set(picker.apps.map(a=>a.exe.toLowerCase()));
    // Lines that aren't a known installed app stay as-is (typed by hand).
    picker.manual=lines.filter(l=>!catalog.has(l.toLowerCase()));
    renderPickerList();
  }).catch(()=>{
    $('appPickerList').innerHTML='<p class="muted">Couldn\'t read your installed apps here. You can still type names in the box.</p>';
  });
}

function renderPickerList(){
  const q=$('appPickerSearch').value.trim().toLowerCase();
  const box=$('appPickerList'); box.innerHTML='';
  const shown=picker.apps.filter(a=>!q || a.name.toLowerCase().includes(q) || a.exe.toLowerCase().includes(q));
  if(!shown.length){ box.innerHTML='<p class="muted">No matching apps.</p>'; return; }
  shown.forEach(a=>{
    const on=picker.selected.has(a.exe.toLowerCase());
    const row=document.createElement('div'); row.className='pick-row'+(on?' on':'');
    row.innerHTML='<div class="pick-tick"></div><div class="pick-text"><span class="pick-name"></span><span class="pick-exe"></span></div>';
    row.querySelector('.pick-name').textContent=a.name;
    row.querySelector('.pick-exe').textContent=a.exe;
    row.onclick=()=>{
      const k=a.exe.toLowerCase();
      if(picker.selected.has(k)) picker.selected.delete(k); else picker.selected.add(k);
      row.classList.toggle('on'); updatePickerCount();
    };
    box.appendChild(row);
  });
}
function updatePickerCount(){
  $('appPickerCount').textContent=picker.selected.size+' selected';
  // With a search typed, the buttons act on the matching apps only.
  const q=$('appPickerSearch').value.trim();
  $('appPickerAll').textContent=q?'Select all shown':'Select all';
  $('appPickerNone').textContent=q?'Deselect shown':'Deselect all';
}
function pickerShown(){
  const q=$('appPickerSearch').value.trim().toLowerCase();
  return picker.apps.filter(a=>!q || a.name.toLowerCase().includes(q) || a.exe.toLowerCase().includes(q));
}
$('appPickerAll').onclick=()=>{ pickerShown().forEach(a=>picker.selected.add(a.exe.toLowerCase())); renderPickerList(); updatePickerCount(); };
$('appPickerNone').onclick=()=>{
  const q=$('appPickerSearch').value.trim();
  if(!q){ picker.selected.clear(); picker.manual=[]; }   // also clears typed-in names
  else pickerShown().forEach(a=>picker.selected.delete(a.exe.toLowerCase()));
  renderPickerList(); updatePickerCount();
};

$('appPickerSearch').oninput=()=>{ renderPickerList(); updatePickerCount(); };
$('appPickerClose').onclick=()=>$('appPicker').classList.add('hidden');
$('appPicker').onclick=(e)=>{ if(e.target===$('appPicker')) $('appPicker').classList.add('hidden'); };
$('appPickerSave').onclick=async()=>{
  const chosen=picker.apps.filter(a=>picker.selected.has(a.exe.toLowerCase())).map(a=>a.exe);
  const merged=[...new Set([...picker.manual, ...chosen])];
  if(picker.onSave){
    const btn=$('appPickerSave'); btn.disabled=true;
    try{
      const ok=await picker.onSave(merged);
      if(ok===false) return;                 // refused: keep the picker open
    } finally { btn.disabled=false; }
  } else {
    picker.target.value=merged.join('\n');
    picker.target.dataset.dirty='1';
  }
  $('appPicker').classList.add('hidden');
};

$('pickApps').onclick=()=>openAppPicker('listApps','Choose apps to block','Tick the apps to block in this list. Scroll or search to find them.');
$('chooseAllowedApps').onclick=()=>openAppPicker('allowedApps','Choose apps to allow','Tick the apps allowed to run. Everything else is closed while the allow-list is on.',
  async(list)=>{
    const af=state.appFilter||{};
    const r=await api.setAppFilter(af.enabled, list);
    if(r && r.error){ alert(r.error); return false; }
    state=r; delete $('allowedApps').dataset.dirty; renderFilter(); return true;
  });

// ---- Unlock-method modal ----
let ucState=null; // { cfg, onSave }
let ucSnapshot=''; // cfg when the modal opened / last saved
function toCfg(lockObj){
  lockObj=lockObj||{};
  return {
    methods:(lockObj.methods||[]).slice(),
    waitMinutes:lockObj.waitMinutes||30,
    cooldownSeconds:lockObj.cooldownSeconds||15,
    ranges:JSON.parse(JSON.stringify(lockObj.ranges||[])),
    passwordSet:!!lockObj.passwordHash,
    password:'', clearPassword:false
  };
}
const UC_METHODS=[
  {key:'password',label:'Password'},
  {key:'timer',label:'Timer (wait after activating)'},
  {key:'cooldown',label:'Cooldown (wait after pressing unlock)'},
  {key:'schedule',label:'Follow schedules (locked during set times)'}
];
function openUnlock(cfg, onSave){ ucState={cfg,onSave}; ucSnapshot=JSON.stringify(cfg); renderUc(); $('ucModal').classList.remove('hidden'); }
function reallyCloseUc(){ $('ucModal').classList.add('hidden'); ucState=null; }
async function closeUc(){
  if(ucState && JSON.stringify(ucState.cfg)!==ucSnapshot){
    const ok=window.confirm('You have unsaved unlock-method changes.\n\nOK = Save and close\nCancel = Discard changes');
    if(ok){ if(!(await doUcSave())) return; } // save failed (e.g. 24/7 schedule) -> stay open
  }
  reallyCloseUc();
}
function renderUc(){
  const box=$('ucMethods'); box.innerHTML=''; const cfg=ucState.cfg;
  UC_METHODS.forEach(m=>{
    const on=cfg.methods.includes(m.key);
    const row=document.createElement('div'); row.className='uc-row';
    const head=document.createElement('label'); head.className='switch-row';
    const sp=document.createElement('span'); sp.textContent=m.label;
    const cb=document.createElement('input'); cb.type='checkbox'; cb.checked=on;
    cb.onchange=()=>{ if(cb.checked){ if(!cfg.methods.includes(m.key))cfg.methods.push(m.key);} else { cfg.methods=cfg.methods.filter(x=>x!==m.key);} renderUc(); };
    head.appendChild(sp); head.appendChild(cb); row.appendChild(head);
    if(on){
      const det=document.createElement('div'); det.className='uc-detail';
      if(m.key==='password'){
        const inp=document.createElement('input'); inp.type='password';
        inp.placeholder=cfg.passwordSet?'Password is set - type to change':'Set a password';
        inp.oninput=()=>{ cfg.password=inp.value; };
        det.appendChild(inp);
        if(cfg.passwordSet){ const clr=document.createElement('button'); clr.className='btn-outline small'; clr.textContent='Clear password'; clr.onclick=()=>{ cfg.clearPassword=true; cfg.passwordSet=false; renderUc(); }; det.appendChild(clr); }
      } else if(m.key==='timer'){
        const inp=document.createElement('input'); inp.type='number'; inp.min='0'; inp.value=cfg.waitMinutes; inp.oninput=()=>cfg.waitMinutes=Number(inp.value)||0;
        const lab=document.createElement('span'); lab.className='muted'; lab.textContent=' minutes';
        det.appendChild(inp); det.appendChild(lab);
      } else if(m.key==='cooldown'){
        const inp=document.createElement('input'); inp.type='number'; inp.min='0'; inp.value=cfg.cooldownSeconds; inp.oninput=()=>cfg.cooldownSeconds=Number(inp.value)||0;
        const lab=document.createElement('span'); lab.className='muted'; lab.textContent=' seconds';
        det.appendChild(inp); det.appendChild(lab);
      } else if(m.key==='schedule'){
        if(!cfg.ranges.length) cfg.ranges.push(defaultRange());
        const rb=document.createElement('div');
        const reRender=()=>renderRangesInto(rb, cfg.ranges, reRender);
        reRender();
        const add=document.createElement('button'); add.className='btn-outline small'; add.textContent='+ Add time';
        add.onclick=()=>{ cfg.ranges.push(defaultRange()); reRender(); };
        const note=document.createElement('p'); note.className='muted'; note.textContent='Locked while inside these times. Must leave at least one free minute a week.';
        det.appendChild(rb); det.appendChild(add); det.appendChild(note);
      }
      row.appendChild(det);
    }
    box.appendChild(row);
  });
}
$('ucClose').onclick=closeUc;
$('ucSave').onclick=async()=>{ if(await doUcSave()) reallyCloseUc(); };
async function doUcSave(){
  const cfg=ucState.cfg;
  const payload={ methods:cfg.methods, waitMinutes:cfg.waitMinutes, cooldownSeconds:cfg.cooldownSeconds, ranges:cfg.ranges };
  if(cfg.password) payload.password=cfg.password;
  if(cfg.clearPassword) payload.clearPassword=true;
  const ok=await ucState.onSave(payload);
  if(ok===false) return false;       // onSave rejected (e.g. 24/7 schedule) -> keep editing
  ucSnapshot=JSON.stringify(ucState.cfg);
  return true;
}

// ---- Deactivate (shared) ----
function lockFor(kind, id){
  if(kind==='global') return state.strict||{};
  if(kind==='adult') return state.adultStrict||{};
  return ((state.lists||[]).find(l=>l.id===id)||{}).strict||{};
}
async function doDeactivate(kind, id){
  // Only ask for a password when this lock actually uses one. (Electron doesn't
  // support window.prompt reliably, so never block on it for non-password locks.)
  const lk=lockFor(kind,id);
  const needsPw=(lk.methods||[]).includes('password') && lk.passwordHash;
  let pw='';
  if(needsPw){ try{ pw=window.prompt('Enter password to unlock:')||''; }catch(e){ pw=''; } }
  let r;
  if(kind==='global') r=await api.deactivateStrict(pw);
  else if(kind==='adult') r=await api.adultStrictDeactivate(pw);
  else r=await api.listStrictDeactivate(id,pw);
  if(r.state) state=r.state;
  if(!r.ok) alert(r.reason||'Locked.');
  await refresh();
}

// ---- Global Strict ----
function renderGlobalStrict(){
  const st=state.strict||{};
  // Always derive from the SAVED lock (now persisted), so a refresh can't wipe it.
  globalCfg=toCfg(st);
  const methods=(st.methods||[]);
  if(st.enabled){
    const uw=unlockWhenText(st);
    const um=methods.length?(' Unlock: '+methods.join(' + ')+'.'):'';
    $('strictStatus').textContent='On - everything is locked.' + um + (uw?('  '+uw):'');
    $('strictToggle').textContent='Deactivate Strict Mode';
    $('strictUnlockBtn').disabled=true;
  } else {
    $('strictStatus').textContent='Off.' + (methods.length?(' Unlock method: '+methods.join(' + ')):' No unlock method set (would turn off instantly).');
    $('strictToggle').textContent='Activate Strict Mode';
    $('strictUnlockBtn').disabled=false;
  }
}
$('strictUnlockBtn').onclick=()=>openUnlock(toCfg(state.strict), async(cfg)=>{
  const r=await api.strictUnlockConfig(cfg);
  if(r.error){ alert(r.error); return false; }
  state=r; renderGlobalStrict(); return true;
});
$('strictToggle').onclick=async()=>{
  const st=state.strict||{};
  if(!st.enabled){
    // The unlock method is already saved; activate uses the stored config.
    const r=await api.activateStrict({});
    if(r.error){ alert(r.error); return; }
    state=r;
  } else {
    await doDeactivate('global');
    return;
  }
  renderGlobalStrict();
};

// ---- Weekly unlock window ----
const DAYNAMES=['Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday'];
function renderWeekly(){
  if(!$('wwEnabled')) return;
  const w=state.weeklyWindow||{enabled:false,day:0,start:'03:00',minutes:1};
  $('wwEnabled').checked=!!w.enabled;
  $('wwDay').value=String(w.day||0);
  $('wwStart').value=w.start||'03:00';
  $('wwMinutes').value=w.minutes||1;
  const s=$('wwStatus');
  if(w.enabled){
    const when = withinWeekly(w) ? '🔓 Open now — you can turn things off until it closes.'
                                 : ('🔒 Next opens '+fmtWhen(nextWeeklyStart(w))+'.');
    s.textContent='Locked all week except '+DAYNAMES[w.day||0]+' '+(w.start||'03:00')+' for '+(w.minutes||1)+' min — the only time anything can be turned off.  '+when;
  } else {
    s.textContent='Off — Strict Mode uses its own unlock method instead.';
  }
}
if($('wwSave')) $('wwSave').onclick=async()=>{
  const win={enabled:$('wwEnabled').checked, day:Number($('wwDay').value), start:$('wwStart').value||'03:00', minutes:Math.max(1,Number($('wwMinutes').value)||1)};
  const r=await api.setWeeklyWindow(win);
  if(r.error){ alert(r.error); } else { state=r; renderWeekly(); alert('Weekly window saved.'); }
};

// ---- Scheduled Sign-Out: sign a Windows account out on a schedule ----
let frRanges=[];
let frUsersLoaded=false;
function renderFrRanges(){ if($('frRanges')) renderRangesInto($('frRanges'), frRanges, renderFrRanges); }
if($('frAddRangeBtn')) $('frAddRangeBtn').onclick=()=>{ frRanges.push(defaultRange()); renderFrRanges(); };
if($('frSave')) $('frSave').onclick=async()=>{
  const u=$('frUser').value;
  if(!u){ alert('Pick a Windows account to sign out.'); return; }
  const accounts = frRanges.length ? [{username:u, enabled:true, ranges:frRanges}] : [];
  const r=await api.setFrozenAccounts(accounts);
  if(r.error){ alert(r.error); } else { state=r; renderFrozen(); alert(frRanges.length?('Sign-out schedule saved for '+u):'Sign-out schedule cleared.'); }
};
async function renderFrozen(){
  if(!$('frUser')) return;
  if(!frUsersLoaded){
    frUsersLoaded=true;
    let users=[]; try{ users=await api.listUsers(); }catch(e){}
    const sel=$('frUser'); sel.innerHTML='';
    if(!users.length){ const o=document.createElement('option'); o.value=''; o.textContent='(Windows only)'; sel.appendChild(o); }
    users.forEach(u=>{ const o=document.createElement('option'); o.value=u; o.textContent=u; sel.appendChild(o); });
    const fa=(state.frozenAccounts||[])[0];
    if(fa){ sel.value=fa.username; frRanges=JSON.parse(JSON.stringify(fa.ranges||[])); }
    renderFrRanges();
  }
  const fa=(state.frozenAccounts||[])[0];
  $('frStatus').textContent = fa ? ('Signing out "'+fa.username+'" on '+(fa.ranges||[]).length+' schedule(s).') : 'No account set to sign out yet.';
}

// ---- Adult & Web filter ----
function renderFilter(){
  $('adultToggle').checked=!!state.adultFilter;

  const wf=state.webFilter||{enabled:false, allowedSites:[]};
  $('webToggle').checked=!!wf.enabled;
  if(document.activeElement!==$('allowedSites')) $('allowedSites').value=(wf.allowedSites||[]).join('\n');
  $('webHint').textContent = wf.enabled
    ? 'On: only the sites above can be opened. Install the StrictBlocker extension in Chrome/Edge (see README).'
    : 'Off: all browsing allowed.';

  const af=state.appFilter||{enabled:false, allowedApps:[]};
  $('appToggle').checked=!!af.enabled;
  if(document.activeElement!==$('allowedApps') && !$('allowedApps').dataset.dirty) $('allowedApps').value=(af.allowedApps||[]).join('\n');
  $('appHint').textContent = af.enabled
    ? 'On: only the apps above can run — everything else is closed on sight, including apps running as administrator (keeps working even with the StrictBlocker window closed).'
    : 'Off: apps run normally (only your block lists apply).';

  updateBlockedViews();
}

// Friendly names for the browsers the web filter closes.
const BLOCKED_BROWSER_NAMES = {
  'firefox.exe':'Firefox','librewolf.exe':'LibreWolf','waterfox.exe':'Waterfox','tor.exe':'Tor Browser',
  'iexplore.exe':'Internet Explorer','orbita.exe':'GoLogin','adspower.exe':'AdsPower','adspower_global.exe':'AdsPower',
  'sunbrowser.exe':'AdsPower','dolphin_anty.exe':'Dolphin Anty','dolphinanty.exe':'Dolphin Anty','mimic.exe':'Multilogin',
  'stealthfox.exe':'Multilogin','incogniton.exe':'Incogniton','octo_browser.exe':'Octo Browser','octobrowser.exe':'Octo Browser',
  'kameleo.exe':'Kameleo','kameleo.cli.exe':'Kameleo','undetectable.exe':'Undetectable','morelogin.exe':'MoreLogin',
  'lalicat.exe':'Lalicat','vmlogin.exe':'VMLogin','mullvadbrowser.exe':'Mullvad Browser','epic.exe':'Epic',
  'maxthon.exe':'Maxthon','palemoon.exe':'Pale Moon','basilisk.exe':'Basilisk','safari':'Safari'
};
function browserLabel(tok){ return BLOCKED_BROWSER_NAMES[tok] || tok.replace(/\.exe$/i,''); }

// "What's blocked" flip-side on the allow-list cards. Live (polled).
let blockedBusy=false;
async function updateBlockedViews(){
  if(!api.filtersBlocked || blockedBusy) return;
  blockedBusy=true;
  try{
    const af=state.appFilter||{enabled:false, allowedApps:[]};
    const wf=state.webFilter||{enabled:false, allowedSites:[]};
    const allowedApps=(af.allowedApps||[]);
    const r=await api.filtersBlocked(allowedApps);

    // --- App allow-list flip side ---
    const appBox=$('appBlockedBox');
    const showApp = af.enabled || allowedApps.length>0;
    appBox.classList.toggle('hidden', !showApp);
    if(showApp){
      $('appBlockedTitle').textContent = af.enabled
        ? 'What\'s being closed right now'
        : 'If you turn this on now, these open apps would be closed';
      const list=$('appBlockedList'); list.innerHTML='';
      const blocked=r.appsBlocked||[];
      if(!blocked.length){
        const s=document.createElement('span'); s.className='muted';
        s.textContent = af.enabled ? 'Nothing to close — only allowed apps are open.' : 'None of your open apps would be closed right now.';
        list.appendChild(s);
      } else {
        blocked.forEach(a=>{
          const el=document.createElement('span'); el.className='chip-blocked';
          el.textContent=a.name; el.title=a.exe; list.appendChild(el);
        });
      }
    }

    // --- Web allow-list flip side ---
    const webBox=$('webBlockedBox');
    const showWeb = wf.enabled || (wf.allowedSites||[]).length>0;
    webBox.classList.toggle('hidden', !showWeb);
    if(showWeb){
      const n=(wf.allowedSites||[]).length;
      $('webBlockedSummary').textContent =
        (wf.enabled ? 'Blocked now: ' : 'Would be blocked: ') +
        'every website except the '+n+' allowed '+(n===1?'site':'sites')+' above. '+
        'Non-Chromium and anti-detect browsers are closed so the filter can\'t be skipped.';
      const bb=$('webBlockedBrowsers'); bb.innerHTML='';
      const browsers=r.webBrowsers||[];
      if(browsers.length){
        const lead=document.createElement('span'); lead.className='muted'; lead.style.width='100%';
        lead.textContent = (wf.enabled?'Closing now:':'Open now and would be closed:');
        bb.appendChild(lead);
        browsers.forEach(tok=>{
          const el=document.createElement('span'); el.className='chip-blocked';
          el.textContent=browserLabel(tok); el.title=tok; bb.appendChild(el);
        });
      }
    }
  }catch(e){ /* best-effort */ }
  finally{ blockedBusy=false; }
}
// Keep the flip-side lists fresh while the window is open.
if(typeof window!=='undefined') setInterval(()=>{ try{ updateBlockedViews(); }catch(e){} }, 4000);
$('adultToggle').onchange=async(e)=>{ const r=await api.setAdultFilter(e.target.checked); if(r.error){alert(r.error);e.target.checked=!e.target.checked;} else state=r; renderFilter(); };
$('webToggle').onchange=async(e)=>{
  const sites=$('allowedSites').value.split('\n').map(s=>s.trim()).filter(Boolean);
  const r=await api.setWebFilter(e.target.checked, sites);
  if(r.error){ alert(r.error); e.target.checked=!e.target.checked; } else state=r;
  renderFilter();
};
$('saveAllowed').onclick=async()=>{
  const sites=$('allowedSites').value.split('\n').map(s=>s.trim()).filter(Boolean);
  const wf=state.webFilter||{};
  const r=await api.setWebFilter(wf.enabled, sites);
  if(r.error){ alert(r.error); } else { state=r; renderFilter(); }
};
$('appToggle').onchange=async(e)=>{
  if(e.target.checked && !confirm('Turn on the app allow-list? Every app NOT on your list will be closed immediately. Make sure the apps you need are listed first.')){ e.target.checked=false; return; }
  const list=$('allowedApps').value.split('\n').map(s=>s.trim()).filter(Boolean);
  const r=await api.setAppFilter(e.target.checked, list);
  if(r.error){ alert(r.error); e.target.checked=!e.target.checked; } else state=r;
  renderFilter();
};
$('allowedApps').addEventListener('input',()=>{ $('allowedApps').dataset.dirty='1'; });
$('saveAllowedApps').onclick=async()=>{
  const list=$('allowedApps').value.split('\n').map(s=>s.trim()).filter(Boolean);
  const af=state.appFilter||{};
  const r=await api.setAppFilter(af.enabled, list);
  if(r.error){ alert(r.error); } else { state=r; delete $('allowedApps').dataset.dirty; renderFilter(); }
};

// ---- Automatic updates ----
if($('autoUpdateToggle')){
  $('autoUpdateToggle').onchange=async(e)=>{ await api.setAutoUpdate(e.target.checked); };
  // Show background (automatic) updates as they happen.
  setInterval(async()=>{
    if(state) $('autoUpdateToggle').checked = state.autoUpdate !== false;
    let st=null; try{ st=await api.updateStatus(); }catch{}
    if(!st || Date.now()-(st.t||0) > 10*60000) return;
    if(st.state==='downloading') $('updateHint').textContent='⬇ Downloading the new version… '+(st.pct!=null?st.pct+'%':'')+(st.attempt>1?' (try '+st.attempt+' of 3)':'');
    else if(st.state==='error') $('updateHint').textContent='⚠ Update failed: '+(st.err||'unknown error')+'. It will try again in a few minutes.';
    else if(st.state==='installing') $('updateHint').textContent='Installing the new version… StrictBlocker will close and reopen by itself.';
  },3000);
}

// ---- Strict Mode exceptions (loosening switches) ----
function renderStrictOptions(){
  if($('requireExtToggle') && state) $('requireExtToggle').checked=!!state.requireExtension;
  if(!$('optAllowUpdates') || !state) return;
  $('optAllowUpdates').checked=!!state.strictAllowUpdates;
  $('optAllowInstallers').checked=!!state.allowListInstallers;
  if($('optCoolingOff')) $('optCoolingOff').checked=!!state.strictCoolingOff;
}
for(const [id,key] of [['optAllowUpdates','strictAllowUpdates'],['optAllowInstallers','allowListInstallers'],['optCoolingOff','strictCoolingOff']]){
  if(!$(id)) continue;
  $(id).onchange=async(e)=>{
    const r=await api.setStrictOptions({[key]:e.target.checked});
    if(r && r.error){ alert(r.error); e.target.checked=!e.target.checked; return; }
    state=r; renderStrictOptions(); doCheckUpdate(true);
  };
}
if($('requireExtToggle')) $('requireExtToggle').onchange=async(e)=>{
  if(e.target.checked && !(state && state.extEverConnected) &&
     !confirm('The extension has never connected on this PC, so EVERY browser will be closed until it does. Turn this on anyway?')){ e.target.checked=false; return; }
  const r=await api.setStrictOptions({requireExtension:e.target.checked});
  if(r && r.error){ alert(r.error); e.target.checked=!e.target.checked; return; }
  state=r; renderStrictOptions();
};
setInterval(renderStrictOptions,3000);

// ---- Updates ----
async function renderVersion(){
  if(!api.updateVersion || !$('verText')) return;
  try{ const v=await api.updateVersion(); $('verText').textContent = (v.version||'')+' (build '+(v.build||0)+')'; }catch{}
}
async function doCheckUpdate(silent){
  if(!api.checkUpdate) return;
  const hint=$('updateHint'), ib=$('installUpdateBtn');
  if(!silent && hint) hint.textContent='Checking…';
  let r; try{ r=await api.checkUpdate(); }catch{ r=null; }
  if(!r){ if(hint) hint.textContent='Could not check for updates.'; return; }
  if(r.error){ if(hint && !silent) hint.textContent=r.error; return; }
  if(r.updateAvailable){
    if(ib) ib.style.display = r.strictOn ? 'none' : '';
    const why = {
      publishedDuringLock: '🔔 Build '+r.latest+' is waiting: it came out after this Strict Mode lock started, so it installs by itself once the lock ends (that rule stops a bypass version made mid-lock).',
      notAllowed: '🔔 An update is available. Updates are switched off during Strict Mode (Strict Mode tab → Exceptions), so it installs once Strict Mode ends.',
      noService: '🔔 An update is available, but StrictBlocker\'s protection service isn\'t running. It installs once Strict Mode ends.'
    };
    if(hint) hint.textContent = r.strictOn
      ? (why[r.waitReason] || '🔔 An update is available. It installs once Strict Mode ends.')
      : '🔔 An update is available. Click "Update now".';
  } else {
    if(ib) ib.style.display='none';
    if(hint && !silent) hint.textContent='✅ You\'re on the latest version.';
    else if(hint) hint.textContent='';
  }
}
if($('checkUpdateBtn')) $('checkUpdateBtn').onclick=()=>doCheckUpdate(false);
if($('installUpdateBtn')) $('installUpdateBtn').onclick=async()=>{
  if(!confirm('Download and install the latest StrictBlocker now? The app will close while it updates.')) return;
  $('updateHint').textContent='Downloading update…';
  const r=await api.installUpdate();
  if(r && r.error){ $('updateHint').textContent='⚠ '+r.error; return; }
  if(!(r && r.viaHelper)){ $('updateHint').textContent='Installer launched — follow the prompts.'; return; }
  // The protection service downloads + installs it; follow along.
  const t=setInterval(async()=>{
    let st=null; try{ st=await api.updateStatus(); }catch{}
    if(!st || st.id!==r.id) return;
    if(st.state==='downloading') $('updateHint').textContent='Downloading the update… '+(st.pct!=null?st.pct+'%':'');
    else if(st.state==='installing') $('updateHint').textContent='Installing… StrictBlocker will close and reopen by itself in a minute.';
    else if(st.state==='error'){ clearInterval(t); $('updateHint').textContent='⚠ Update failed: '+(st.err||'unknown error'); }
  },1500);
};
renderVersion();
doCheckUpdate(true);

// ---- Settings ----
$('startupToggle').onchange=async(e)=>{ const r=await api.setStartup(e.target.checked); if(r&&r.error){ alert(r.error); e.target.checked=!e.target.checked; } else state=r; };

// ---- BitLocker (detect + guide) ----
async function renderBitlocker(){
  if(!api.getBitlocker) return;
  let b; try{ b=await api.getBitlocker(); }catch{ return; }
  const card=$('bitlockerCard'); if(!card) return;
  if(!b || b.supported===false){ card.style.display='none'; return; }
  card.style.display='';
  const s=$('bitlockerStatus');
  if(b.on===true){
    s.textContent='✅ BitLocker is ON for this PC.'; s.style.color='#36c17a';
    $('bitlockerBtn').style.display='none';
  } else if(b.on===false){
    s.textContent='⚠ BitLocker is OFF for this PC.'; s.style.color='#e5a53b';
    $('bitlockerBtn').style.display='';
  } else {
    // Can't read the status yet (needs the background helper, which refreshes it
    // within a minute of install/launch).
    s.textContent='Checking BitLocker status… (give the background helper a minute)';
    s.style.color='#9a9ab0';
    $('bitlockerBtn').style.display='';
  }
}
if($('bitlockerBtn')) $('bitlockerBtn').onclick=async()=>{ await api.openBitlocker(); };
renderBitlocker();

// ---- BitLocker recovery-key vault ----
async function renderBlKey(){
  if(!api.getBitlockerKey || !$('blKeyStatus')) return;
  let r; try{ r=await api.getBitlockerKey(); }catch{ return; }
  $('blKeyStatus').textContent = r.has ? '🔑 A recovery key is saved.' : 'No key saved yet.';
  const reveal=$('blKeyReveal');
  // Hide any previously revealed key whenever we refresh/lock.
  if(r.locked){ reveal.textContent = r.has ? '🔒 Hidden while Strict Mode is on. Turn Strict Mode off to view it.' : ''; reveal.style.color='#e5a53b'; }
  else { reveal.style.color='#9a9ab0'; }
  if($('blPdfStatus')){
    $('blPdfStatus').textContent = r.hasPdf ? '📄 A recovery-key file is saved.' : 'No file uploaded yet.';
  }
}
if($('blKeySave')) $('blKeySave').onclick=async()=>{
  const v=$('blKeyInput').value.trim();
  if(!v){ alert('Paste your recovery key first.'); return; }
  await api.setBitlockerKey(v);
  $('blKeyInput').value='';
  await renderBlKey();
  alert('Recovery key saved.');
};
if($('blKeyShow')) $('blKeyShow').onclick=async()=>{
  const r=await api.getBitlockerKey();
  const reveal=$('blKeyReveal');
  if(!r.has){ reveal.textContent='No key saved yet.'; reveal.style.color='#9a9ab0'; return; }
  if(r.locked){ reveal.textContent='🔒 Hidden while Strict Mode is on. Turn Strict Mode off to view it.'; reveal.style.color='#e5a53b'; return; }
  reveal.textContent='Recovery key: '+r.key; reveal.style.color='#36c17a';
};
if($('blPdfUpload')) $('blPdfUpload').onclick=async()=>{
  const r=await api.uploadKeyPdf();
  if(r && r.ok){ await renderBlKey(); alert('Recovery-key file saved.'); }
  else if(r && r.error){ alert('Could not save: '+r.error); }
};
if($('blPdfOpen')) $('blPdfOpen').onclick=async()=>{
  const r=await api.openKeyPdf();
  if(r && r.locked){ alert('Hidden while Strict Mode is on. Turn Strict Mode off to open it.'); }
  else if(r && r.error){ alert(r.error); }
};
renderBlKey();

// ---- Admin lockdown (Option A): stop even an admin uninstalling it ----
function genPassword(len){
  // A-Z a-z 2-9 and a few safe symbols; avoids ambiguous chars (0/O/1/l/I).
  const chars='ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789!@#$%*+=?';
  const a=new Uint32Array(len); (window.crypto||window.msCrypto).getRandomValues(a);
  let out=''; for(let i=0;i<len;i++) out+=chars[a[i]%chars.length];
  return out;
}

let adminInfoCache=null;
async function renderAdminLockdown(){
  const card=$('adminLockdownCard');
  if(!api.adminInfo || !card) return;
  let info; try{ info=await api.adminInfo(); }catch{ return; }
  adminInfoCache=info;
  // Always show on Windows. (The app runs un-elevated, so we can't reliably
  // detect admin here - and showing the setup never hurts: a standard user who
  // runs it just creates the sealed admin.)
  if(!info || !info.supported){ card.style.display='none'; return; }
  card.style.display='';
  const setup=$('adminLockSetup'), done=$('adminLockDone'), status=$('adminLockStatus');
  if(info.done){
    setup.style.display='none'; done.style.display='';
    status.textContent = info.helperAlive ? '🔒 Admin lockdown is set up on this PC.' : '🔒 Admin lockdown is set (protection service starting…).';
    // Reveal availability
    const rt=$('adminRevealText');
    if(info.strictOn){ rt.textContent='🔒 Hidden while Strict Mode is on — turn Strict Mode off to see it.'; rt.style.color='#e5a53b'; rt.dataset.shown='0'; if($('adminRevealBtn')) $('adminRevealBtn').textContent='Show the admin password'; }
    else if(rt.dataset.shown!=='1'){ rt.textContent=''; if($('adminRevealBtn')) $('adminRevealBtn').textContent='Show the admin password'; }
  } else {
    setup.style.display=''; done.style.display='none';
    status.textContent = '';
  }
}

// ----- Guided wizard -----
let ldPassword='';
function ldShow(step){ ['ldStep1','ldStep2','ldStep3'].forEach(s=>{ if($(s)) $(s).style.display = (s===step)?'':'none'; }); }
async function openLockdownWizard(){
  const m=$('lockdownModal'); if(!m) return;
  // Warn if the protection service isn't alive yet (lockdown needs it).
  let info; try{ info=await api.adminInfo(); }catch{}
  if($('ldHelperWarn')) $('ldHelperWarn').style.display = (info && info.helperAlive)?'none':'';
  ldShow('ldStep1'); m.classList.remove('hidden');
}
function closeLockdownWizard(){ const m=$('lockdownModal'); if(m) m.classList.add('hidden'); }

if($('ldCancel1')) $('ldCancel1').onclick=closeLockdownWizard;
if($('ldNext1')) $('ldNext1').onclick=()=>{
  ldPassword=genPassword(20);
  if($('ldPwText')) $('ldPwText').textContent=ldPassword;
  if($('ldConfirm')) $('ldConfirm').value='';
  if($('ldMatch')) $('ldMatch').textContent='';
  if($('ldNext2')) $('ldNext2').disabled=true;
  ldShow('ldStep2');
};
if($('ldBack2')) $('ldBack2').onclick=()=>ldShow('ldStep1');
// Gate "Lock it down" on pasting the password back correctly (proves it's saved).
if($('ldConfirm')) $('ldConfirm').oninput=(e)=>{
  const ok = e.target.value === ldPassword && ldPassword.length>0;
  if($('ldMatch')){ $('ldMatch').textContent = e.target.value ? (ok?'✓ matches':'✗ no match') : ''; $('ldMatch').style.color = ok?'#36c17a':'#e06a6a'; }
  if($('ldNext2')) $('ldNext2').disabled=!ok;
};
if($('ldCopyPw')) $('ldCopyPw').onclick=()=>{ try{ navigator.clipboard.writeText(ldPassword); $('ldCopyPw').textContent='Copied'; setTimeout(()=>{$('ldCopyPw').textContent='Copy';},1500); }catch{} };
// Save the password to a text file the user chooses.
if($('ldSavePw')) $('ldSavePw').onclick=()=>{
  try{
    const body='StrictBlocker admin account\r\nUser: AppBlockerAdmin\r\nPassword: '+ldPassword+'\r\n\r\nKeep this safe. You need it to uninstall StrictBlocker or do admin tasks.\r\n';
    const blob=new Blob([body],{type:'text/plain'});
    const a=document.createElement('a'); a.href=URL.createObjectURL(blob); a.download='StrictBlocker-admin-password.txt';
    document.body.appendChild(a); a.click(); setTimeout(()=>{ URL.revokeObjectURL(a.href); a.remove(); },1000);
    $('ldSavePw').textContent='Saved'; setTimeout(()=>{$('ldSavePw').textContent='Save to a file';},1500);
  }catch(e){}
};
if($('ldNext2')) $('ldNext2').onclick=async()=>{
  ldShow('ldStep3');
  if($('ldResultTitle')) $('ldResultTitle').textContent='Setting it up…';
  if($('ldResultText')) $('ldResultText').textContent='Creating the admin account and switching you to a standard user. This takes a few seconds.';
  if($('ldDone')) $('ldDone').style.display='none';
  const r=await api.adminLockdown({ account:'AppBlockerAdmin', password:ldPassword });
  if(!r||!r.ok){ ldResult(false, (r&&r.error)||'Could not start.'); return; }
  pollAdminResult(r.id, (ok,err)=>ldResult(ok,err));
};
function ldResult(ok,err){
  if($('ldResultTitle')) $('ldResultTitle').textContent = ok ? '✅ Done — you\'re locked in' : '⚠ Couldn\'t finish';
  if($('ldResultText')) $('ldResultText').textContent = ok
    ? 'Your everyday account is now a Standard user, and the admin password is sealed. While Strict Mode is on, StrictBlocker can\'t be uninstalled. Sign out and back in once to finish applying it.'
    : ('Nothing was changed. '+(err||'')+' Make sure the protection service is running, then try again.');
  if($('ldDone')) $('ldDone').style.display='';
  renderAdminLockdown();
}
if($('ldDone')) $('ldDone').onclick=closeLockdownWizard;
if($('adminLockStart')) $('adminLockStart').onclick=openLockdownWizard;

// Poll the result of a queued admin command (helper runs on its ~3s tick).
// Keeps waiting (up to ~3.5 min) while the service is alive and working on it;
// gives up quickly only if the service isn't running at all.
function pollAdminResult(id, cb){
  let tries=0, deadSince=0;
  const iv=setInterval(async()=>{
    tries++;
    let r; try{ r=await api.adminResult(id); }catch{ r=null; }
    if(r && !r.pending){ clearInterval(iv); cb(!!r.ok, r.error||''); return; }
    const alive = !!(r && r.alive);
    if(!alive){ if(!deadSince) deadSince=Date.now(); } else deadSince=0;
    if(deadSince && Date.now()-deadSince > 30000){ clearInterval(iv); cb(false, 'The protection service isn\'t running on this PC. Restart the PC (it starts with Windows), then try again.'); return; }
    if(r && r.working && $('ldResultText')) $('ldResultText').textContent='Windows is creating the admin account and switching you to a standard user. This can take a minute or two on some PCs. Please wait…';
    if(tries>140){ clearInterval(iv); cb(false, 'This is taking unusually long. It may still finish by itself: check back in a few minutes.'); }
  }, 1500);
}

// ----- Recovery actions (shown once lockdown is done) -----
if($('adminRevealBtn')) $('adminRevealBtn').onclick=async()=>{
  const rt=$('adminRevealText'), btn=$('adminRevealBtn');
  // Toggle: if it's currently shown, hide it.
  if(rt.dataset.shown==='1'){ rt.textContent=''; rt.dataset.shown='0'; btn.textContent='Show the admin password'; return; }
  let info; try{ info=await api.adminInfo(); }catch{}
  if(!info){ return; }
  if(info.strictOn){ rt.textContent='🔒 Hidden while Strict Mode is on — turn Strict Mode off to see it.'; rt.style.color='#e5a53b'; rt.dataset.shown='0'; return; }
  if(info.revealable && info.pw){ rt.textContent='Admin account: '+info.account+'   Password: '+info.pw; rt.style.color='#36c17a'; rt.dataset.shown='1'; btn.textContent='Hide the admin password'; }
  else { rt.textContent='Not available yet — the protection service may still be starting.'; rt.style.color='#9a9ab0'; rt.dataset.shown='0'; }
};
if($('adminOwnPwSave')) $('adminOwnPwSave').onclick=async()=>{
  const v=$('adminOwnPw').value.trim();
  if(v.length<8){ $('adminLockMsg').textContent='Use at least 8 characters.'; return; }
  $('adminLockMsg').textContent='Updating…';
  const r=await api.adminSetPw({ password:v });
  if(!r||!r.ok){ $('adminLockMsg').textContent=(r&&r.error)||'Failed.'; return; }
  pollAdminResult(r.id,(ok,err)=>{ $('adminOwnPw').value=''; $('adminLockMsg').textContent = ok?'✅ Admin password updated.':('⚠ '+(err||'Failed.')); renderAdminLockdown(); });
};
if($('adminRestoreBtn')) $('adminRestoreBtn').onclick=async()=>{
  $('adminLockMsg').textContent='Restoring…';
  const r=await api.adminRestore();
  if(!r||!r.ok){ $('adminLockMsg').textContent=(r&&r.error)||'Turn Strict Mode off first.'; return; }
  pollAdminResult(r.id,(ok,err)=>{ $('adminLockMsg').textContent = ok
    ? '✅ Your account has admin rights again. Sign out and back in, then you can uninstall from Settings › Apps. (Use "Remove my admin rights again" below to re-lock.)'
    : ('⚠ '+(err||'Failed.')); renderAdminLockdown(); });
};
if($('adminRelockBtn')) $('adminRelockBtn').onclick=async()=>{
  $('adminLockMsg').textContent='Re-locking…';
  const r=await api.adminRelock();
  if(!r||!r.ok){ $('adminLockMsg').textContent=(r&&r.error)||'Turn Strict Mode off first.'; return; }
  pollAdminResult(r.id,(ok,err)=>{ $('adminLockMsg').textContent = ok
    ? '✅ Your account is a Standard user again — StrictBlocker is locked down. Sign out and back in to finish applying it.'
    : ('⚠ '+(err||'Failed.')); renderAdminLockdown(); });
};
if($('adminTeardownBtn')) $('adminTeardownBtn').onclick=async()=>{
  if(!confirm('Delete the AppBlockerAdmin account from this PC and give your account admin back? Strict Mode must be off.')) return;
  $('adminLockMsg').textContent='Removing the account…';
  const r=await api.adminTeardown();
  if(!r||!r.ok){ $('adminLockMsg').textContent=(r&&r.error)||'Turn Strict Mode off first.'; return; }
  pollAdminResult(r.id,(ok,err)=>{ $('adminLockMsg').textContent = ok
    ? '✅ Done. The AppBlockerAdmin account is deleted and your account has admin again. Sign out and back in to finish.'
    : ('⚠ '+(err||'Failed.')); renderAdminLockdown(); });
};
renderAdminLockdown();

// ---- Export to USB ----
if($('exportCard')){
  let exporting=false;
  if(api.onUsbExportProgress) api.onUsbExportProgress((msg)=>{ if(exporting) $('exportStatus').textContent=msg; });
  $('exportGo').onclick=async()=>{
    const st=$('exportStatus'), btn=$('exportGo');
    btn.disabled=true; exporting=true; st.textContent='Exporting…';
    try{
      const r=await api.usbExport({ password:$('exportPassword').value, includeInstaller:$('exportInstaller').checked, lockdown:$('exportLockdown').checked });
      if(!r || r.canceled){ st.textContent=''; return; }
      if(r.error){ st.textContent='⚠️ '+r.error; return; }
      $('exportPassword').value='';
      st.textContent='✅ Exported to '+r.root+': '+[r.installer?'installer':null,'settings',r.signedIn?'sign-in for '+r.email:null, r.lockdown?(r.adminPwIncluded?'admin lockdown (same password)':'admin lockdown (new PC gets its own password)'):null].filter(Boolean).join(', ')+'. Safe to remove the stick (use Eject first).'+(r.installerError?' (Installer download failed: '+r.installerError+')':'');
      renderUsb();
    } finally { btn.disabled=false; exporting=false; }
  };
}

// ---- Sync activity line ----
async function renderSyncActivity(){
  if(!$('cloudNowStatus') || !api.cloudActivity) return;
  let a; try{ a=await api.cloudActivity(); }catch{ return; }
  if(!a || $('cloudNowStatus').dataset.busy) return;
  const t=(x)=>new Date(x.t).toLocaleTimeString([], {hour:'2-digit',minute:'2-digit'});
  const parts=[];
  if(a.sent) parts.push('Last sent '+t(a.sent)+' ('+a.sent.what.join(', ')+')');
  if(a.received) parts.push('last received '+t(a.received)+' ('+a.received.what.join(', ')+')');
  $('cloudNowStatus').textContent=(a.error?'⚠ '+a.error+'. ':'')+(parts.join(' · ')||'Nothing sent or received since StrictBlocker started.');
}
setInterval(renderSyncActivity,5000); renderSyncActivity();

// ---- Sync now buttons ----
if($('cloudSendNow')){
  $('cloudSendNow').onclick=async()=>{ $('cloudNowStatus').textContent='Sending…'; const r=await api.cloudSendNow();
    $('cloudNowStatus').textContent=r&&r.error?'⚠ '+r.error:'✓ Sent. Your other signed-in devices pick it up within a few seconds (a locked device only takes stricter changes).'; };
  $('cloudGetNow').onclick=async()=>{ $('cloudNowStatus').textContent='Getting…'; const r=await api.cloudGetNow();
    $('cloudNowStatus').textContent=r&&r.error?'⚠ '+r.error:'✓ Up to date with your account.'; refresh(); };
}

// ---- USB stick sync ----
async function renderUsb(st){
  if(!$('usbCard') || !api.usbStatus) return;
  try{ st=st||await api.usbStatus(); }catch{ return; }
  if(!st) return;
  $('usbEnabled').checked=st.enabled;
  let msg;
  if(st.error) msg='⚠️ '+st.error;
  else if(st.sticks && st.sticks.length) msg='🟢 Stick plugged in'+(st.lastSync?' · synced '+new Date(st.lastSync).toLocaleTimeString():'');
  else msg='No sync stick plugged in.'+(st.lastSync?' Last synced '+new Date(st.lastSync).toLocaleString()+'.':'');
  $('usbStatus').textContent=msg;
}
if($('usbCard')){
  $('usbSetup').onclick=async()=>{ renderUsb(await api.usbSetup()); refresh(); };
  $('usbSyncNow').onclick=async()=>{ renderUsb(await api.usbSyncNow()); refresh(); };
  $('usbEnabled').onchange=async()=>renderUsb(await api.usbEnabled($('usbEnabled').checked));
  renderUsb(); setInterval(()=>renderUsb(),5000);
}

// ---- Account & sync (Supabase) ----
const PLAT_ICON={ windows:'🪟', macos:'🍎', android:'📱', ios:'📱', linux:'🐧' };
async function renderCloud(){
  if(!api.cloudStatus || !$('cloudCard')) return;
  let st; try{ st=await api.cloudStatus(); }catch{ return; }
  const notCfg=$('cloudNotConfigured'), out=$('cloudSignedOut'), inn=$('cloudSignedIn');
  notCfg.style.display = st.configured ? 'none' : '';
  out.style.display    = (st.configured && !st.signedIn) ? '' : 'none';
  inn.style.display    = (st.configured && st.signedIn) ? '' : 'none';
  if(st.signedIn){
    $('cloudWho').textContent = st.email || '(account)';
    const ss=$('cloudSyncSettings');
    if(ss){ ss.checked = st.syncSettings !== false;
      ss.onchange=async()=>{ ss.disabled=true; try{ await api.cloudSyncSettings(ss.checked); await refresh(); } finally { ss.disabled=false; } }; }
    let devs=[]; try{ devs=await api.cloudDevices(); }catch{}
    const box=$('cloudDevices');
    const others = devs.filter(d=>!d.isThis).length;
    box.innerHTML = devs.length ? (devs.map(d=>{
      const icon=PLAT_ICON[d.platform]||'💻';
      const me = d.isThis ? ' <span class="muted">(this device)</span>' : '';
      const btns = d.isThis ? '' :
        `<button class="btn-outline small" data-strict="${d.id}">Strict on</button>
         <button class="btn-outline small" data-lock="${d.id}">Lock all</button>
         <button class="btn-outline small" data-remove="${d.id}" title="Remove this device" style="color:#e06a6a">Remove</button>`;
      return `<div class="row-between" style="padding:6px 0;border-bottom:1px solid #191922">
        <span>${icon} <b>${d.name||'Device'}</b>${me}</span><span>${btns}</span></div>`;
    }).join('') + (others>1 ? `<div class="row-between" style="padding:8px 0"><span class="muted">${others} other devices (remove duplicates/old ones here)</span><button id="cloudRemoveOthers" class="btn-outline small" style="color:#e06a6a">Remove all other devices</button></div>` : ''))
      : '<span class="muted">No other devices yet. Sign in on your phone to see it here.</span>';
    box.querySelectorAll('[data-strict]').forEach(b=> b.onclick=async()=>{ await api.cloudSend('strict_on', b.dataset.strict); alert('Strict Mode command sent.'); });
    box.querySelectorAll('[data-lock]').forEach(b=> b.onclick=async()=>{ await api.cloudSend('lock_all', b.dataset.lock); alert('Lock command sent.'); });
    box.querySelectorAll('[data-remove]').forEach(b=> b.onclick=async()=>{ if(!confirm('Remove this device from your account?')) return; await api.cloudRemoveDevice(b.dataset.remove); await renderCloud(); });
    const ro=$('cloudRemoveOthers'); if(ro) ro.onclick=async()=>{ if(!confirm('Remove ALL devices except this one? (They re-appear if they sign in again.)')) return; await api.cloudRemoveOthers(); await renderCloud(); };
  }
}
if($('cloudSignIn')) $('cloudSignIn').onclick=async()=>{
  $('cloudMsg').textContent='Signing in…';
  const r=await api.cloudSignIn($('cloudEmail').value.trim(), $('cloudPassword').value);
  $('cloudMsg').textContent = r.error ? ('⚠ '+r.error) : '';
  if(r.ok){ $('cloudPassword').value=''; await renderCloud(); await refresh(); }
};
if($('cloudSignUp')) $('cloudSignUp').onclick=async()=>{
  $('cloudMsg').textContent='Creating account…';
  const r=await api.cloudSignUp($('cloudEmail').value.trim(), $('cloudPassword').value);
  if(r.error){ $('cloudMsg').textContent='⚠ '+r.error; return; }
  $('cloudMsg').textContent = r.needsConfirm ? 'Check your email to confirm, then sign in.' : '';
  if(r.ok && !r.needsConfirm){ await renderCloud(); await refresh(); }
};
if($('cloudSignOut')) $('cloudSignOut').onclick=async()=>{ await api.cloudSignOut(); await renderCloud(); };
if($('cloudSaveKeys')) $('cloudSaveKeys').onclick=async()=>{
  await api.cloudSetKeys($('cloudUrl').value.trim(), $('cloudAnon').value.trim());
  alert('Saved. Please close and reopen StrictBlocker to connect.');
};
if(api.onCloudChanged) api.onCloudChanged(()=>{ refresh(); renderCloud(); });
renderCloud();
$('enforcementToggle').onchange=async(e)=>{ const r=await api.setEnforcement(e.target.checked); if(r.error){alert(r.error);e.target.checked=!e.target.checked;} else state=r; };

// Browser-extension install switch (the only way to remove it; locked while any lock is on).
// Which locks are currently on (so we can tell the user what blocks removal).
function activeLockNames(){
  const names=[];
  if(state.strict && state.strict.enabled) names.push('Strict Mode');
  return names;
}

function renderExtEnabled(){
  const t=$('extEnabledToggle'); if(!t) return;
  const on = state.extensionEnabled !== false;
  t.checked = on;
  const hint=$('extEnabledHint');
  if(!hint) return;
  if(!on){
    hint.textContent='⚠ Force-install lifted. Now FULLY RESTART your browser (close every window — check it\'s not still running in the tray — then reopen, or use brave://restart) for the extension to actually disappear. Re-check this to reinstall and protect it.';
    return;
  }
  const locks=activeLockNames();
  if(locks.length){
    hint.textContent='🔒 Protected and force-installed. This switch is locked by: '+locks.join(', ')+' (can\'t be turned off until those are off). If a browser still shows a "Remove" button, FULLY RESTART that browser so the install-lock applies.';
  } else {
    hint.textContent='🛡 Force-installing in Chrome, Edge & Brave. The extension can\'t be removed there — but a browser only applies the lock after a FULL RESTART. If you still see a "Remove" button, close every window of that browser (check the tray) and reopen it (or brave://restart).';
  }
}
if($('extEnabledToggle')) $('extEnabledToggle').onchange=async(e)=>{
  const want=e.target.checked;
  if(!want && !confirm('Remove the browser extension?\n\nThis lifts the force-install. You then need to FULLY RESTART your browser (close all windows) for the extension to disappear. Website blocking inside the browser stops until you turn this back on.')){
    e.target.checked=true; return;
  }
  const r=await api.setExtensionEnabled(want);
  if(r.error){ alert(r.error); e.target.checked=!want; } else { state=r; renderExtEnabled(); }
};

setInterval(()=>{ refresh(); }, 5000);
refresh();

})();


// Add the extension by hand (before the Web Store approves it).
for (const [id, b] of [['extManualChrome', 'chrome'], ['extManualEdge', 'edge'], ['extManualBrave', 'brave']]) {
  const btn = document.getElementById(id);
  if (!btn) continue;
  btn.addEventListener('click', async () => {
    const msg = document.getElementById('extManualMsg');
    const r = await window.api.extInstallManually(b);
    if (msg) msg.textContent = r && r.ok
      ? 'Folder opened: ' + r.folder + ' - now Developer mode > Load unpacked > pick that folder.'
      : 'Could not prepare the extension: ' + ((r && r.error) || 'unknown error');
  });
}
