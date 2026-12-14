/* Ficha Campo – Acompanhamento · ponte iPhone (PWA) equivalente à V31 Android.
   Substitui a interface nativa "Android" do aplicativo Android por recursos do Safari:
   câmera/arquivos, IndexedDB, GPS, compartilhamento e impressão.
   As chaves de armazenamento vêm de window.FC_CFG (definido no index.html), para que
   a versão de TESTE nunca toque nos dados da versão oficial. */
(() => {
  'use strict';

  const CFG = Object.assign({
    stateKey: 'ficha_campo_lavra_v01',
    mediaDb: 'ficha_campo_iphone_media_v01',
    stateDb: 'ficha_campo_iphone_state_v01',
    prefKey: 'fc_iphone'
  }, window.FC_CFG || {});

  /* ======================= utilidades ======================= */
  const cache = new Map();          // path -> registro de mídia (com previewDataUrl)
  let audioSession = null;
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const uuid = () => (crypto.randomUUID ? crypto.randomUUID() : (Date.now() + '-' + Math.random().toString(36).slice(2)));

  function lsGet(k) { try { return localStorage.getItem(k); } catch (_) { return null; } }
  function lsSet(k, v) { try { localStorage.setItem(k, v); return true; } catch (_) { return false; } }
  function lsDel(k) { try { localStorage.removeItem(k); } catch (_) {} }
  function pref(name, fallback) { const v = lsGet(CFG.prefKey + '_' + name); return v == null ? fallback : v; }
  function setPref(name, v) { lsSet(CFG.prefKey + '_' + name, v); }

  function callback(name, payload) {
    try { const fn = window[name]; if (typeof fn === 'function') fn(payload); }
    catch (e) { console.error(name, e); }
  }

  const safe = s => { s = String(s || 'sem-id').trim(); return (s || 'sem-id').replace(/[^A-Za-z0-9._-]/g, '-'); };
  const folderSafe = s => { s = String(s || 'Empreendimento sem nome').trim(); return (s || 'Empreendimento sem nome').replace(/[\\/:*?"<>|]/g, '-').replace(/\s+/g, ' '); };
  const pad2 = v => { const n = parseInt(v, 10); return Number.isFinite(n) ? String(n).padStart(2, '0') : safe(v); };
  const condFolder = c => String(c) === 'GERAL' ? 'GERAL' : `Item_${pad2(c)}`;
  const pointFolder = p => {
    p = String(p);
    if (p === 'GERAL') return 'GERAL';
    if (p.startsWith('PONTO_')) return `Ponto_${p.slice(6)}`;
    if (p.startsWith('SUBITEM_')) return safe(p);
    return `Ponto_${pad2(p)}`;
  };
  function evidenceName(process, cond, point, date, kind, seq, ext) {
    let name = safe(process);
    if (String(cond) === 'GERAL') name += '_GERAL';
    else name += `_Item_${pad2(cond)}_${pointFolder(point)}`;
    return name + `_${safe(date)}_${kind}_${String(seq).padStart(2, '0')}${ext}`;
  }

  /* ======================= IndexedDB genérico ======================= */
  function makeDb(name, setup) {
    let p = null;
    function open() {
      if (p) return p;
      p = new Promise((resolve, reject) => {
        const req = indexedDB.open(name, 1);
        req.onupgradeneeded = () => setup(req.result);
        req.onsuccess = () => {
          const db = req.result;
          db.onversionchange = () => { try { db.close(); } catch (_) {} p = null; };
          try { db.onclose = () => { p = null; }; } catch (_) {}
          resolve(db);
        };
        req.onerror = () => { p = null; reject(req.error || new Error('Armazenamento indisponível.')); };
      });
      return p;
    }
    async function run(store, mode, fn, retry = true) {
      try {
        const db = await open();
        const tx = db.transaction(store, mode);
        const done = new Promise((res, rej) => { tx.oncomplete = res; tx.onabort = () => rej(tx.error || new Error('Transação cancelada.')); });
        const out = await fn(tx.objectStore(store));
        await done;
        return out;
      } catch (e) {
        if (retry && /InvalidState|TransactionInactive|closing/i.test(String(e && (e.name + e.message)))) { p = null; await sleep(80); return run(store, mode, fn, false); }
        throw e;
      }
    }
    return { run };
  }
  const rq = req => new Promise((res, rej) => { req.onsuccess = () => res(req.result); req.onerror = () => rej(req.error); });

  const mediaDb = makeDb(CFG.mediaDb, db => {
    if (!db.objectStoreNames.contains('media')) {
      const s = db.createObjectStore('media', { keyPath: 'path' });
      s.createIndex('visitId', 'visitId', { unique: false });
    }
  });
  const stateDb = makeDb(CFG.stateDb, db => { if (!db.objectStoreNames.contains('state')) db.createObjectStore('state'); });

  async function putMedia(rec) { await mediaDb.run('media', 'readwrite', s => rq(s.put(rec))); cache.set(rec.path, rec); return rec; }
  async function getAllMedia() { return (await mediaDb.run('media', 'readonly', s => rq(s.getAll()))) || []; }
  async function getMedia(path) {
    const hit = cache.get(path); if (hit) return hit;
    const rec = await mediaDb.run('media', 'readonly', s => rq(s.get(path)));
    if (rec) cache.set(path, rec);
    return rec || null;
  }
  async function deleteMedia(path) { if (!path) return; await mediaDb.run('media', 'readwrite', s => rq(s.delete(path))); cache.delete(path); }
  async function mediaForVisit(visitId) { return (await getAllMedia()).filter(r => r.visitId === visitId); }

  /* ======================= salvamento da ficha =======================
     O app grava tudo no localStorage (limite ~5 MB no iPhone, e falha calada).
     Aqui cada salvamento vai também para o IndexedDB, que não tem esse limite.
     Na abertura, vale a cópia mais nova das duas. */
  const AT_KEY = CFG.stateKey + '__at';
  let stateBackup = '';
  let pendingState = null, stateTimer = null, quotaWarned = false;

  async function preloadState() {
    let rec = null;
    try { rec = await stateDb.run('state', 'readonly', s => rq(s.get('db'))); } catch (_) {}
    const lsRaw = lsGet(CFG.stateKey);
    const lsAt = Number(lsGet(AT_KEY)) || 0;
    if (rec && rec.raw && (!lsRaw || (rec.savedAt || 0) > lsAt)) {
      stateBackup = rec.raw;
      if (!(lsSet(CFG.stateKey, rec.raw) && lsSet(AT_KEY, String(rec.savedAt || Date.now())))) lsDel(CFG.stateKey);
    } else {
      stateBackup = lsRaw || '';
    }
  }
  async function flushState() {
    clearTimeout(stateTimer); stateTimer = null;
    const p = pendingState; if (!p) return;
    pendingState = null;
    try { await stateDb.run('state', 'readwrite', s => rq(s.put({ raw: p.raw, savedAt: p.at }, 'db'))); }
    catch (e) { console.warn('Cópia de segurança não gravada', e); }
  }
  function backupState(raw) {
    raw = String(raw || '');
    const at = Date.now();
    stateBackup = raw;
    let lsOk = false;
    try { lsOk = localStorage.getItem(CFG.stateKey) === raw; } catch (_) {}
    if (lsOk) lsSet(AT_KEY, String(at));
    else {
      lsDel(CFG.stateKey);           // evita que uma cópia antiga no localStorage vença na próxima abertura
      if (!quotaWarned) { quotaWarned = true; console.warn('localStorage cheio: usando só o IndexedDB.'); }
    }
    pendingState = { raw, at };
    clearTimeout(stateTimer);
    stateTimer = setTimeout(flushState, lsOk ? 600 : 50);
  }
  document.addEventListener('visibilitychange', () => { if (document.hidden) flushState(); });
  window.addEventListener('pagehide', flushState);

  /* ======================= arquivos e imagens ======================= */
  function fileInput({ accept = '*/*', multiple = false, capture = null } = {}) {
    return new Promise(resolve => {
      const input = document.createElement('input');
      input.type = 'file'; input.accept = accept; input.multiple = multiple;
      if (capture) input.setAttribute('capture', capture);
      input.style.cssText = 'position:fixed;left:-9999px;top:0';
      document.body.appendChild(input);
      let finished = false;
      const done = files => { if (finished) return; finished = true; setTimeout(() => input.remove(), 50); resolve(Array.from(files || [])); };
      input.addEventListener('change', () => done(input.files), { once: true });
      input.addEventListener('cancel', () => done([]), { once: true });
      input.click();
    });
  }
  function loadImage(blob) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(blob), img = new Image();
      img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
      img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('Não foi possível ler esta imagem.')); };
      img.src = url;
    });
  }
  async function loadOriented(blob) {
    if ('createImageBitmap' in window) { try { return await createImageBitmap(blob, { imageOrientation: 'from-image' }); } catch (_) {} }
    return loadImage(blob);
  }
  const dimsOf = img => ({ w: img.naturalWidth || img.width, h: img.naturalHeight || img.height });
  function drawScaled(src, maxDim) {
    const { w, h } = src instanceof HTMLCanvasElement ? { w: src.width, h: src.height } : dimsOf(src);
    const k = Math.min(1, maxDim / Math.max(w, h));
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(w * k)); c.height = Math.max(1, Math.round(h * k));
    const ctx = c.getContext('2d', { alpha: false });
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height);
    ctx.drawImage(src, 0, 0, c.width, c.height);
    return c;
  }
  const toBlob = (c, q = 0.9) => new Promise((res, rej) => c.toBlob(b => b ? res(b) : rej(new Error('Não foi possível converter a imagem.')), 'image/jpeg', q));
  const preview = c => drawScaled(c, 1600).toDataURL('image/jpeg', 0.8);

  /* ======================= GPS, UTM e carimbo ======================= */
  const STAMP_DEF = { on: true, dt: true, utm: true, ll: true, place: true };
  function stampOpts() {
    const o = Object.assign({}, STAMP_DEF);
    try { const x = JSON.parse(pref('stamp', '{}')); Object.keys(STAMP_DEF).forEach(k => { if (typeof x[k] === 'boolean') o[k] = x[k]; }); } catch (_) {}
    return o;
  }
  const stampWantsGps = o => o.on && (o.utm || o.ll || o.place);

  function utmText(lat, lon) {
    if (lat < -80 || lat > 84) return '';
    const a = 6378137.0, f = 1 / 298.257222101, e2 = f * (2 - f), k0 = 0.9996;
    let zone = Math.floor((lon + 180) / 6) + 1; zone = Math.min(60, Math.max(1, zone));
    const rad = x => x * Math.PI / 180;
    const l0 = rad((zone - 1) * 6 - 180 + 3), p = rad(lat), l = rad(lon);
    const ep2 = e2 / (1 - e2), sn = Math.sin(p), cs = Math.cos(p), tn = Math.tan(p);
    const N = a / Math.sqrt(1 - e2 * sn * sn), T = tn * tn, C = ep2 * cs * cs, A = cs * (l - l0);
    const M = a * ((1 - e2 / 4 - 3 * e2 * e2 / 64 - 5 * e2 ** 3 / 256) * p
      - (3 * e2 / 8 + 3 * e2 * e2 / 32 + 45 * e2 ** 3 / 1024) * Math.sin(2 * p)
      + (15 * e2 * e2 / 256 + 45 * e2 ** 3 / 1024) * Math.sin(4 * p)
      - (35 * e2 ** 3 / 3072) * Math.sin(6 * p));
    const E = k0 * N * (A + (1 - T + C) * A ** 3 / 6 + (5 - 18 * T + T * T + 72 * C - 58 * ep2) * A ** 5 / 120) + 500000;
    let Nn = k0 * (M + N * tn * (A * A / 2 + (5 - T + 9 * C + 4 * C * C) * A ** 4 / 24 + (61 - 58 * T + T * T + 600 * C - 330 * ep2) * A ** 6 / 720));
    if (lat < 0) Nn += 10000000;
    const band = 'CDEFGHJKLMNPQRSTUVWX'.charAt(Math.min(19, Math.floor((lat + 80) / 8)));
    const fmt = n => Math.round(n).toLocaleString('pt-BR');
    return `${zone}${band}  E ${fmt(E)}  N ${fmt(Nn)}`;
  }

  let gpsWatch = null, lastFix = null;
  function startGps() {
    if (!navigator.geolocation || gpsWatch != null) return;
    try {
      gpsWatch = navigator.geolocation.watchPosition(pos => { lastFix = { lat: pos.coords.latitude, lon: pos.coords.longitude, acc: pos.coords.accuracy, t: Date.now() }; },
        () => {}, { enableHighAccuracy: true, maximumAge: 15000, timeout: 60000 });
    } catch (_) {}
  }
  function stopGps() { try { if (gpsWatch != null) navigator.geolocation.clearWatch(gpsWatch); } catch (_) {} gpsWatch = null; }
  async function waitFix(ms) {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      if (lastFix && Date.now() - lastFix.t < 120000 && (lastFix.acc <= 50 || Date.now() - t0 > ms / 2)) return lastFix;
      await sleep(250);
    }
    return lastFix && Date.now() - lastFix.t < 300000 ? lastFix : null;
  }
  async function placeName(lat, lon) {
    if (navigator.onLine === false) return '';
    try {
      const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 4000);
      const r = await fetch(`https://nominatim.openstreetmap.org/reverse?format=json&zoom=10&accept-language=pt-BR&lat=${lat}&lon=${lon}`, { signal: ctl.signal });
      clearTimeout(t);
      const j = await r.json(), ad = j.address || {};
      const city = ad.city || ad.town || ad.village || ad.municipality || ad.county || '';
      const state = ad.state || '';
      return [city, state].filter(Boolean).join(' - ');
    } catch (_) { return ''; }
  }

  function drawStamp(canvas, lines) {
    const ctx = canvas.getContext('2d'), w = canvas.width, h = canvas.height;
    const big = Math.max(28, Math.min(w, h) * 0.034), mid = big * 0.82, pad = big * 0.62;
    const sizes = lines.map((_, i) => i === 0 && lines.bigFirst ? big : (lines.bigFirst ? mid : (i === 0 ? big : mid)));
    let contentH = 0; sizes.forEach(s => { contentH += s * 1.30; });
    const boxH = contentH + pad * 1.6, top = Math.max(0, h - boxH), fade = boxH * 0.55;
    const g = ctx.createLinearGradient(0, Math.max(0, top - fade), 0, top);
    g.addColorStop(0, 'rgba(0,0,0,0)'); g.addColorStop(1, 'rgba(0,0,0,0.59)');
    ctx.fillStyle = g; ctx.fillRect(0, Math.max(0, top - fade), w, top - Math.max(0, top - fade));
    ctx.fillStyle = 'rgba(0,0,0,0.59)'; ctx.fillRect(0, top, w, h - top);
    let y = top + pad * 0.8; const maxText = w - pad * 2;
    ctx.textBaseline = 'alphabetic';
    lines.forEach((txt, i) => {
      let size = sizes[i];
      ctx.font = `${size}px -apple-system, Helvetica, Arial, sans-serif`;
      let tw = ctx.measureText(txt).width;
      if (tw > maxText) { size = Math.max(12, size * maxText / tw); ctx.font = `${size}px -apple-system, Helvetica, Arial, sans-serif`; tw = ctx.measureText(txt).width; }
      y += sizes[i];
      ctx.shadowColor = 'rgba(0,0,0,0.78)'; ctx.shadowBlur = Math.max(2, big / 14); ctx.shadowOffsetY = Math.max(1, big / 30);
      ctx.fillStyle = i === 0 ? '#fff' : 'rgba(255,255,255,0.94)';
      ctx.fillText(txt, w - pad - tw, y);
      y += sizes[i] * 0.30;
    });
    ctx.shadowColor = 'transparent';
  }

  /* ======================= fotos ======================= */
  let photoBusy = false;
  function uniqueSeq(kind, visitId, cond, point, process, date, ext) {
    let seq = 1;
    const used = new Set(); for (const r of cache.values()) if (r.visitId === visitId) used.add(r.name);
    while (used.has(evidenceName(process, cond, point, date, kind, seq, ext))) seq++;
    return seq;
  }
  function mediaPath(kindFolder, process, visitId, cond, point, name) {
    // o "/visitId/" no caminho é usado pelo app para religar a foto à vistoria certa
    return `pwa-media://${kindFolder}/${safe(process)}/${visitId}/${condFolder(cond)}/${pointFolder(point)}/${name}`;
  }

  async function takePhoto(process, enterprise, visitId, cond, point, date) {
    if (photoBusy) return callback('nativePhotoError', 'Aguarde: a foto anterior ainda está sendo processada.');
    const opts = stampOpts();
    if (stampWantsGps(opts)) startGps();
    let files;
    try { files = await fileInput({ accept: 'image/*', capture: 'environment' }); }
    catch (e) { stopGps(); return callback('nativePhotoError', 'Não foi possível abrir a câmera: ' + (e?.message || e)); }
    if (!files.length) { stopGps(); return callback('nativePhotoError', 'Fotografia cancelada.'); }
    photoBusy = true;
    try {
      const when = new Date();
      const img = await loadOriented(files[0]);
      const canvas = drawScaled(img, 2560);
      const out = { stampApplied: false };
      const dt = when.toLocaleDateString('pt-BR') + ' ' + when.toLocaleTimeString('pt-BR', { hour12: false });
      out.stampDateTime = dt;
      let fix = null, place = '';
      if (stampWantsGps(opts)) fix = await waitFix(lastFix ? 1500 : 8000);
      stopGps();
      if (fix) {
        out.latitude = fix.lat; out.longitude = fix.lon; if (fix.acc != null) out.accuracy = fix.acc;
        if (opts.on && opts.place) { place = await placeName(fix.lat, fix.lon); if (place) out.location = place; }
      }
      if (opts.on) {
        const lines = [];
        const accTxt = fix && fix.acc != null ? `  (±${Math.round(fix.acc)} m)` : '';
        if (opts.dt) lines.push(dt.replace(' ', '   '));
        if (fix && opts.utm) { const u = utmText(fix.lat, fix.lon); if (u) lines.push('UTM ' + u + accTxt); }
        if (fix && opts.ll) lines.push(`${fix.lat.toFixed(6)}, ${fix.lon.toFixed(6)}` + (!opts.utm ? accTxt : ''));
        if (place && opts.place) lines.push(place);
        else if (!fix && (opts.utm || opts.ll || opts.place)) lines.push('Localização indisponível');
        lines.bigFirst = !!opts.dt;
        if (lines.length) { drawStamp(canvas, lines); out.stampApplied = true; }
      }
      const blob = await toBlob(canvas, 0.9);
      const seq = uniqueSeq('Foto', visitId, cond, point, process, date, '.jpg');
      const name = evidenceName(process, cond, point, date, 'Foto', seq, '.jpg');
      const path = mediaPath('Fotos', process, visitId, cond, point, name);
      const archivePath = `Arquivos/Ficha_Campo_Orientacao_Lavra/${folderSafe(enterprise)}/Fotos/${safe(process)}/${safe(date)}/${condFolder(cond)}/${pointFolder(point)}/${name}`;
      await putMedia({ path, kind: 'photo', process, enterprise, visitId, cond, point, date, name, mime: 'image/jpeg', size: blob.size, blob,
        previewDataUrl: preview(canvas), zipPath: `Fotos/${condFolder(cond)}/${pointFolder(point)}/${name}`, archivePath, createdAt: when.toISOString() });
      Object.assign(out, { name, path, cond, point, size: blob.size, publicUri: '', archiveSaved: true, archivePath });
      callback('nativePhotoSaved', JSON.stringify(out));
    } catch (e) {
      callback('nativePhotoError', 'FOTO NÃO SALVA: ' + (e?.message || e));
    } finally { photoBusy = false; stopGps(); }
  }

  function imageDataUrl(path) { return cache.get(path)?.previewDataUrl || ''; }

  function rotateImage(path, degrees) {
    const rec = cache.get(path);
    if (!rec || !rec.blob) return false;
    (async () => {
      try {
        const deg = (((Number(degrees) || 0) % 360) + 360) % 360; if (!deg) return;
        const img = await loadImage(rec.blob), { w, h } = dimsOf(img), swap = deg === 90 || deg === 270;
        const c = document.createElement('canvas'); c.width = swap ? h : w; c.height = swap ? w : h;
        const ctx = c.getContext('2d', { alpha: false });
        ctx.translate(c.width / 2, c.height / 2); ctx.rotate(deg * Math.PI / 180); ctx.drawImage(img, -w / 2, -h / 2, w, h);
        rec.blob = await toBlob(c, 0.9); rec.size = rec.blob.size; rec.previewDataUrl = preview(c);
        await putMedia(rec);
        try { if (typeof window.render === 'function') window.render(); } catch (_) {}
      } catch (e) { alert('Não foi possível girar esta fotografia: ' + (e?.message || e)); }
    })();
    return true;
  }

  function deletePhotoFiles(path) { deleteMedia(path).catch(() => {}); }

  /* ======================= documentos anexados (V31) ======================= */
  const MAX_DOC = 40 * 1024 * 1024;
  async function attachDocument(process, enterprise, visitId, cond, point, date) {
    let files;
    try { files = await fileInput({ accept: '*/*' }); }
    catch (e) { return callback('nativeDocError', 'Não foi possível abrir a lista de arquivos: ' + (e?.message || e)); }
    if (!files.length) return callback('nativeDocError', 'Anexo cancelado.');
    const f = files[0];
    try {
      if (f.size > MAX_DOC) return callback('nativeDocError', `Arquivo muito grande (${Math.round(f.size / 1048576)} MB). O limite é 40 MB.`);
      if (!f.size) throw new Error('o arquivo selecionado está vazio');
      const mime = f.type || 'application/octet-stream';
      const dot = f.name.lastIndexOf('.');
      let ext = dot > 0 ? f.name.slice(dot).toLowerCase().replace(/[^a-z0-9.]/g, '') : '';
      if (!ext) ext = mime === 'application/pdf' ? '.pdf' : mime.startsWith('image/') ? '.jpg' : '';
      let orig = (dot > 0 ? f.name.slice(0, dot) : f.name).normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^A-Za-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40);
      let seq = 1; const used = new Set(); for (const r of cache.values()) if (r.visitId === visitId) used.add(r.name);
      const nm = s => evidenceName(process, cond, point, date, 'Doc', s, '') + (orig ? '_' + orig : '') + ext;
      while (used.has(nm(seq))) seq++;
      const name = nm(seq);
      const path = mediaPath('Fotos', process, visitId, cond, point, name);
      let previewDataUrl = '';
      if (mime.startsWith('image/')) { try { previewDataUrl = preview(drawScaled(await loadOriented(f), 1600)); } catch (_) {} }
      const archivePath = `Arquivos/Ficha_Campo_Orientacao_Lavra/${folderSafe(enterprise)}/Documentos/${safe(process)}/${safe(date)}/${condFolder(cond)}/${pointFolder(point)}/${name}`;
      await putMedia({ path, kind: 'doc', process, enterprise, visitId, cond, point, date, name, originalName: f.name, mime, size: f.size, blob: f,
        previewDataUrl, zipPath: `Fotos/${condFolder(cond)}/${pointFolder(point)}/${name}`, archivePath, createdAt: new Date().toISOString() });
      callback('nativeDocSaved', JSON.stringify({ name, originalName: f.name, path, size: f.size, mime, cond, point, publicUri: '', archiveSaved: true, archivePath }));
    } catch (e) {
      callback('nativeDocError', 'Não foi possível anexar o documento: ' + (e?.message || e));
    }
  }

  async function openDocument(path) {
    try {
      const rec = await getMedia(path);
      if (!rec || !rec.blob) return callback('nativeDocError', 'O arquivo não foi encontrado no aparelho.');
      offerFile(rec.blob, rec.name, rec.mime, 'Documento anexado', true);
    } catch (e) { callback('nativeDocError', 'Não foi possível abrir o documento: ' + (e?.message || e)); }
  }

  /* ======================= áudio, ditado, GPS ======================= */
  async function startAudio(process, enterprise, visitId, cond, point, date) {
    if (audioSession) return callback('nativeAudioError', 'Já existe uma gravação em andamento.');
    try {
      if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder) throw new Error('gravação de áudio indisponível neste aparelho');
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const mime = ['audio/mp4', 'audio/webm;codecs=opus', 'audio/webm'].find(m => MediaRecorder.isTypeSupported?.(m)) || '';
      const recorder = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream);
      const chunks = [];
      recorder.ondataavailable = e => { if (e.data?.size) chunks.push(e.data); };
      recorder.onstop = async () => {
        audioSession = null;
        try {
          const type = recorder.mimeType || mime || 'audio/mp4';
          const blob = new Blob(chunks, { type });
          if (!blob.size) throw new Error('o áudio ficou vazio');
          const ext = type.includes('webm') ? '.webm' : '.m4a';
          const seq = uniqueSeq('Audio', visitId, cond, point, process, date, ext);
          const name = evidenceName(process, cond, point, date, 'Audio', seq, ext);
          const path = mediaPath('Audios', process, visitId, cond, point, name);
          const archivePath = `Arquivos/Ficha_Campo_Orientacao_Lavra/${folderSafe(enterprise)}/Audios/${safe(process)}/${safe(date)}/${condFolder(cond)}/${pointFolder(point)}/${name}`;
          await putMedia({ path, kind: 'audio', process, enterprise, visitId, cond, point, date, name, mime: type, size: blob.size, blob, previewDataUrl: '',
            zipPath: `Audios/${condFolder(cond)}/${pointFolder(point)}/${name}`, archivePath, createdAt: new Date().toISOString() });
          callback('nativeAudioSaved', JSON.stringify({ name, path, cond, point, size: blob.size, publicUri: '', archiveSaved: true, archivePath }));
        } catch (e) { callback('nativeAudioError', 'ÁUDIO NÃO SALVO: ' + (e?.message || e) + '. Grave novamente.'); }
        finally { try { stream.getTracks().forEach(t => t.stop()); } catch (_) {} }
      };
      audioSession = { recorder, stream };
      recorder.start(500);
      callback('nativeAudioStarted', cond + ':' + point);
    } catch (e) { audioSession = null; callback('nativeAudioError', 'Não foi possível iniciar o áudio: ' + (e?.message || e)); }
  }
  function stopAudio() {
    if (!audioSession?.recorder) return callback('nativeAudioError', 'Nenhuma gravação em andamento.');
    try { if (audioSession.recorder.state !== 'inactive') audioSession.recorder.stop(); } catch (e) { callback('nativeAudioError', 'Erro ao parar o áudio: ' + (e?.message || e)); }
  }
  function dictate(target) {
    const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SR) return callback('nativeSpeechError', 'O ditado por botão não está disponível neste iPhone. Toque no campo e use o microfone do teclado.');
    try {
      const r = new SR(); r.lang = 'pt-BR'; r.interimResults = false; r.maxAlternatives = 1;
      r.onresult = ev => callback('nativeSpeech', JSON.stringify({ target, text: ev.results?.[0]?.[0]?.transcript || '' }));
      r.onerror = ev => callback('nativeSpeechError', 'Não foi possível usar o ditado (' + (ev.error || 'erro') + '). Use o microfone do teclado.');
      r.start();
    } catch (_) { callback('nativeSpeechError', 'Não foi possível iniciar o ditado. Use o microfone do teclado.'); }
  }
  function captureLocation(target) {
    if (!navigator.geolocation) return callback('nativeLocationError', 'GPS indisponível neste aparelho.');
    navigator.geolocation.getCurrentPosition(
      pos => callback('nativeLocation', JSON.stringify({ lat: pos.coords.latitude, lon: pos.coords.longitude, accuracy: pos.coords.accuracy ?? -1, target })),
      err => callback('nativeLocationError', err.code === 1 ? 'Permissão de localização negada. Ajustes › Privacidade › Serviços de Localização › Safari.' :
        err.code === 3 ? 'Tempo esgotado procurando GPS. Tente em local aberto ou informe UTM manualmente.' : 'GPS indisponível: ' + (err.message || '')),
      { enableHighAccuracy: true, timeout: 60000, maximumAge: 0 });
  }
  function networkType() {
    if (navigator.onLine === false) return 'none';
    const c = navigator.connection; if (!c) return 'unknown';
    const t = String(c.type || '').toLowerCase();
    return t.includes('wifi') ? 'wifi' : t.includes('cell') ? 'cellular' : t.includes('ethernet') ? 'ethernet' : 'other';
  }

  /* ======================= importação de fichas ======================= */
  const le16 = (a, o) => a[o] | (a[o + 1] << 8);
  const le32 = (a, o) => (a[o] | (a[o + 1] << 8) | (a[o + 2] << 16) | (a[o + 3] << 24)) >>> 0;
  async function inflateRaw(bytes) {
    if (typeof DecompressionStream === 'undefined') throw new Error('este iPhone não descompacta ZIP (atualize o iOS) — importe os arquivos .ficha avulsos');
    return new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw'))).arrayBuffer());
  }
  async function fichaTextsFromZip(file) {
    const a = new Uint8Array(await file.arrayBuffer()); let eocd = -1;
    for (let i = a.length - 22, min = Math.max(0, a.length - 65557); i >= min; i--) if (le32(a, i) === 0x06054b50) { eocd = i; break; }
    if (eocd < 0) throw new Error('ZIP inválido ou incompleto');
    const total = le16(a, eocd + 10); let off = le32(a, eocd + 16); const out = [], dec = new TextDecoder('utf-8');
    for (let i = 0; i < total; i++) {
      if (le32(a, off) !== 0x02014b50) throw new Error('estrutura ZIP não reconhecida');
      const method = le16(a, off + 10), compSize = le32(a, off + 20), nameLen = le16(a, off + 28), extraLen = le16(a, off + 30), commentLen = le16(a, off + 32), localOff = le32(a, off + 42);
      const name = dec.decode(a.slice(off + 46, off + 46 + nameLen));
      const base = name.split('/').pop();
      if (name.toLowerCase().endsWith('.ficha') && !base.startsWith('._') && !name.startsWith('__MACOSX/')) {
        const start = localOff + 30 + le16(a, localOff + 26) + le16(a, localOff + 28), comp = a.slice(start, start + compSize);
        const raw = method === 0 ? comp : method === 8 ? await inflateRaw(comp) : null;
        if (!raw) throw new Error('método de compactação não suportado: ' + method);
        out.push({ name: base, text: dec.decode(raw) });
      }
      off += 46 + nameLen + extraLen + commentLen;
    }
    if (!out.length) throw new Error('o ZIP não contém arquivos .ficha');
    return out;
  }
  function describeFicha(name, text) {
    let obj;
    try { obj = JSON.parse(String(text).replace(/^﻿/, '')); }
    catch (e) { return { ok: false, msg: `${name}: o conteúdo não é uma ficha legível (${e.message}).` }; }
    const ft = obj && obj.file_type, st = obj && obj.sections;
    if (ft !== 'ficha_campo_importavel' || !Array.isArray(st))
      return { ok: false, msg: `${name}: ficha incompatível — file_type recebido: ${JSON.stringify(ft)}; sections: ${Array.isArray(st) ? st.length + ' seções' : typeof st}.` };
    return { ok: true, text: JSON.stringify(obj) };
  }
  async function chooseFichaFile() {
    let files;
    try { files = await fileInput({ accept: '.ficha,.zip,.json,application/zip,application/json,text/plain,application/octet-stream', multiple: true }); }
    catch (_) { return callback('nativeFichaImportError', 'Não foi possível abrir o seletor de fichas.'); }
    if (!files.length) return;
    let ok = 0; const errs = [];
    for (const f of files) {
      try {
        const list = f.name.toLowerCase().endsWith('.zip') ? await fichaTextsFromZip(f) : [{ name: f.name, text: await f.text() }];
        for (const c of list) {
          const d = describeFicha(c.name, c.text);
          if (!d.ok) { errs.push(d.msg); continue; }
          const origErr = window.alert; let failed = '';
          window.alert = m => { if (/Não foi possível importar/.test(String(m))) failed = String(m); else if (!/importada com sucesso/.test(String(m))) origErr(m); };
          try { callback('nativeFichaImported', d.text); } finally { window.alert = origErr; }
          if (failed) errs.push(`${c.name}: ${failed.replace('Não foi possível importar a ficha: ', '')}`); else ok++;
        }
      } catch (e) { errs.push(`${f.name}: ${e?.message || e}`); }
    }
    let msg = ok ? `${ok} ficha(s) importada(s) com sucesso.` : 'Nenhuma ficha foi importada.';
    if (errs.length) msg += `\n\nNão importadas (${errs.length}):\n- ` + errs.slice(0, 12).join('\n- ') + (errs.length > 12 ? `\n… e mais ${errs.length - 12}.` : '');
    alert(msg);
    // uma ficha: fica no cabeçalho dela (para já ajustar a data); várias: volta à lista
    try { if (ok > 1 && typeof window.go === 'function') window.go('home'); } catch (_) {}
  }
  function chooseLicenseFile() { callback('nativeLicenseImportError', 'Este app usa arquivos .ficha.'); }
  function deleteLicenseFiles() {}

  /* ======================= ZIP (sem compactação, memória baixa) ======================= */
  let crcT = null;
  function crc32(bytes, c = 0xFFFFFFFF) {
    if (!crcT) { crcT = new Uint32Array(256); for (let n = 0; n < 256; n++) { let x = n; for (let k = 0; k < 8; k++) x = x & 1 ? 0xEDB88320 ^ (x >>> 1) : x >>> 1; crcT[n] = x >>> 0; } }
    for (let i = 0; i < bytes.length; i++) c = crcT[(c ^ bytes[i]) & 0xFF] ^ (c >>> 8);
    return c;
  }
  const u16 = v => Uint8Array.of(v & 255, (v >>> 8) & 255);
  const u32 = v => Uint8Array.of(v & 255, (v >>> 8) & 255, (v >>> 16) & 255, (v >>> 24) & 255);
  const cat = (...p) => { const o = new Uint8Array(p.reduce((n, x) => n + x.length, 0)); let i = 0; for (const x of p) { o.set(x, i); i += x.length; } return o; };
  async function makeZip(entries, type = 'application/zip') {
    const parts = [], central = []; let offset = 0;
    const d = new Date(), time = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1), date = ((Math.max(1980, d.getFullYear()) - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
    const seen = new Set();
    for (const e of entries) {
      let nm = e.name.replace(/^\/+/, ''); if (seen.has(nm)) continue; seen.add(nm);
      const name = new TextEncoder().encode(nm);
      let data = e.data, crc, size;
      if (data instanceof Blob) {
        size = data.size; crc = 0xFFFFFFFF;
        for (let o = 0; o < size; o += 4194304) crc = crc32(new Uint8Array(await data.slice(o, o + 4194304).arrayBuffer()), crc);
        crc = (crc ^ 0xFFFFFFFF) >>> 0;
      } else {
        if (!(data instanceof Uint8Array)) data = new TextEncoder().encode(String(data ?? ''));
        size = data.length; crc = (crc32(data) ^ 0xFFFFFFFF) >>> 0;
      }
      const local = cat(u32(0x04034b50), u16(20), u16(0x0800), u16(0), u16(time), u16(date), u32(crc), u32(size), u32(size), u16(name.length), u16(0), name);
      parts.push(local, data);
      central.push(cat(u32(0x02014b50), u16(20), u16(20), u16(0x0800), u16(0), u16(time), u16(date), u32(crc), u32(size), u32(size), u16(name.length), u16(0), u16(0), u16(0), u16(0), u32(0), u32(offset), name));
      offset += local.length + size;
    }
    const csize = central.reduce((n, x) => n + x.length, 0);
    return new Blob([...parts, ...central, cat(u32(0x06054b50), u16(0), u16(0), u16(central.length), u16(central.length), u32(csize), u32(offset), u16(0))], { type });
  }

  /* ======================= compartilhar / salvar ======================= */
  // No iPhone o compartilhamento precisa de um toque do usuário; como o arquivo leva
  // alguns segundos para ficar pronto, mostramos um aviso com o botão Compartilhar.
  function offerFile(blob, filename, mime, title, canOpen) {
    const file = new File([blob], filename, { type: mime || blob.type || 'application/octet-stream' });
    let o = document.getElementById('fcShareV31'); if (o) o.remove();
    o = document.createElement('div'); o.id = 'fcShareV31';
    o.style.cssText = 'position:fixed;inset:0;z-index:10000;background:rgba(0,0,0,.55);display:flex;align-items:flex-end;justify-content:center;padding:16px;padding-bottom:max(16px,env(safe-area-inset-bottom))';
    const mb = (blob.size / 1048576).toFixed(blob.size < 1048576 ? 2 : 1);
    o.innerHTML = `<div style="background:#fff;border-radius:18px;max-width:520px;width:100%;padding:18px;font:15px -apple-system,Helvetica,Arial,sans-serif;box-shadow:0 10px 30px rgba(0,0,0,.3)">
      <div style="font-weight:700;font-size:17px;margin-bottom:4px">${title} pronto</div>
      <div style="color:#555;word-break:break-all;margin-bottom:14px">${filename.replace(/[<>&]/g, '')} · ${mb} MB</div>
      <button data-a="share" style="width:100%;padding:14px;border:0;border-radius:12px;background:#1769aa;color:#fff;font-weight:700;font-size:16px;margin-bottom:8px">Compartilhar / Salvar em Arquivos</button>
      ${canOpen ? '<button data-a="open" style="width:100%;padding:13px;border:1px solid #c9ccd1;border-radius:12px;background:#fff;font-size:16px;margin-bottom:8px">Abrir</button>' : ''}
      <button data-a="close" style="width:100%;padding:13px;border:0;border-radius:12px;background:#eef0f3;font-size:16px">Fechar</button></div>`;
    o.addEventListener('click', async ev => {
      const a = ev.target.getAttribute && ev.target.getAttribute('data-a');
      if (ev.target === o || a === 'close') return o.remove();
      if (a === 'open') { const u = URL.createObjectURL(file); window.open(u, '_blank'); setTimeout(() => URL.revokeObjectURL(u), 120000); return; }
      if (a === 'share') {
        try {
          if (navigator.canShare && navigator.canShare({ files: [file] })) { await navigator.share({ files: [file], title: filename }); o.remove(); return; }
        } catch (e) { if (e?.name === 'AbortError') return; }
        const u = URL.createObjectURL(file), link = document.createElement('a');
        link.href = u; link.download = filename; document.body.appendChild(link); link.click(); link.remove();
        setTimeout(() => URL.revokeObjectURL(u), 120000);
      }
    });
    document.body.appendChild(o);
  }
  function busy(on, msg) {
    let b = document.getElementById('fcBusyV31');
    if (!on) { if (b) b.remove(); return; }
    if (!b) { b = document.createElement('div'); b.id = 'fcBusyV31'; b.style.cssText = 'position:fixed;left:50%;bottom:calc(24px + env(safe-area-inset-bottom));transform:translateX(-50%);z-index:10001;background:#202124;color:#fff;padding:12px 18px;border-radius:999px;font:14px -apple-system,Helvetica,Arial,sans-serif;box-shadow:0 4px 14px rgba(0,0,0,.3)'; document.body.appendChild(b); }
    b.textContent = msg || 'Preparando…';
  }
  const mediaEntries = list => list.filter(r => r.blob).map(r => ({ name: r.zipPath || `${r.kind === 'audio' ? 'Audios' : 'Fotos'}/${r.name}`, data: r.blob }));

  function reportFormat() { return pref('report_fmt', 'html') === 'pdf' ? 'pdf' : 'html'; }
  function printHtml(html) {
    let fr = document.getElementById('fcPrintV31'); if (fr) fr.remove();
    fr = document.createElement('iframe'); fr.id = 'fcPrintV31';
    fr.style.cssText = 'position:fixed;right:0;bottom:0;width:1px;height:1px;border:0;opacity:0';
    document.body.appendChild(fr);
    const d = fr.contentWindow.document; d.open(); d.write(html); d.close();
    setTimeout(() => { try { fr.contentWindow.focus(); fr.contentWindow.print(); } catch (e) { alert('Não foi possível abrir a impressão: ' + e.message); } }, 400);
  }
  /* PDF gerado dentro do app (a tela de impressão do Safari não funciona no app instalado
     no ícone). O relatório é desenhado em partes, sem cortar fotos entre páginas. */
  let pdfLib = null;
  function loadPdfLib() {
    if (window.html2pdf) return Promise.resolve();
    if (pdfLib) return pdfLib;
    pdfLib = new Promise((res, rej) => {
      const s = document.createElement('script'); s.src = './html2pdf.bundle.min.js';
      s.onload = () => res(); s.onerror = () => { pdfLib = null; rej(new Error('componente de PDF não carregado (abra o app uma vez com internet)')); };
      document.head.appendChild(s);
    });
    return pdfLib;
  }
  function scopeCss(css, root) {
    return css.replace(/(^|})\s*([^{}@]+)\{/g, (m, end, sel) => end + sel.split(',').map(s => {
      s = s.trim(); if (!s) return s;
      if (/^(html|body)$/i.test(s)) return root;
      return root + ' ' + s.replace(/^(html|body)\s+/i, '');
    }).join(',') + '{');
  }
  async function htmlToPdf(html) {
    await loadPdfLib();
    const doc = new DOMParser().parseFromString(html, 'text/html');
    const css = Array.from(doc.querySelectorAll('style')).map(s => s.textContent).join('\n');
    doc.querySelectorAll('style,script').forEach(n => n.remove());
    const scoped = scopeCss(css, '.fcPdfRoot') + '.fcPdfRoot{font-family:Arial,Helvetica,sans-serif;line-height:1.4;color:#111;background:#fff;width:718px;box-sizing:border-box}.fcPdfRoot img{page-break-inside:avoid}.fcPdfRoot figure,.fcPdfRoot tr,.fcPdfRoot .item,.fcPdfRoot .subitem{page-break-inside:avoid}';
    const host = document.createElement('div');
    host.style.cssText = 'position:fixed;left:-20000px;top:0;width:718px;background:#fff';
    host.innerHTML = `<style>${scoped}</style><div class="fcPdfRoot"></div>`;
    const root = host.querySelector('.fcPdfRoot');
    Array.from(doc.body.childNodes).forEach(n => root.appendChild(document.importNode(n, true)));
    document.body.appendChild(host);
    try {
      await Promise.all(Array.from(root.querySelectorAll('img')).map(im => im.complete ? 0 : new Promise(r => { im.onload = im.onerror = r; })));
      // partes de até ~5 páginas, para caber na memória do iPhone
      const LIMIT = 5200, chunks = []; let cur = [], h = 0;
      for (const el of Array.from(root.children)) {
        const eh = el.getBoundingClientRect().height + 16;
        if (cur.length && h + eh > LIMIT && /^H[12]$/.test(el.tagName)) { chunks.push(cur); cur = []; h = 0; }
        else if (cur.length && h + eh > LIMIT * 1.6) { chunks.push(cur); cur = []; h = 0; }
        cur.push(el); h += eh;
      }
      if (cur.length) chunks.push(cur);
      const mk = els => { const d = document.createElement('div'); d.className = 'fcPdfRoot'; els.forEach(e => d.appendChild(e.cloneNode(true))); const w = document.createElement('div'); w.innerHTML = `<style>${scoped}</style>`; w.appendChild(d); return w; };
      const opt = { margin: [10, 10, 12, 10], image: { type: 'jpeg', quality: 0.85 },
        html2canvas: { scale: 1.6, backgroundColor: '#ffffff', useCORS: true, logging: false },
        jsPDF: { unit: 'mm', format: 'a4', orientation: 'portrait' }, pagebreak: { mode: ['css', 'avoid-all'] } };
      let worker = window.html2pdf().set(opt).from(mk(chunks[0])).toPdf();
      for (let i = 1; i < chunks.length; i++) {
        const part = mk(chunks[i]);
        worker = worker.get('pdf').then(pdf => { pdf.addPage(); busy(true, `Gerando PDF… parte ${i + 1} de ${chunks.length}`); }).from(part).toContainer().toCanvas().toPdf();
      }
      worker = worker.get('pdf').then(pdf => {
        const n = pdf.internal.getNumberOfPages();
        for (let p = 1; p <= n; p++) { pdf.setPage(p); pdf.setFontSize(8); pdf.setTextColor(120); pdf.text(`Página ${p} de ${n}`, 200, 291, { align: 'right' }); }
      });
      return await worker.outputPdf('blob');
    } finally { host.remove(); }
  }

  async function shareReport(filename, html) {
    try {
      const base = safe(filename).replace(/\.html?$/i, '');
      if (reportFormat() === 'pdf') {
        busy(true, 'Gerando PDF…');
        try {
          const pdf = await htmlToPdf(html);
          busy(false);
          offerFile(pdf, base + '.pdf', 'application/pdf', 'Relatório em PDF', true);
        } catch (e) {
          busy(false);
          alert('Não foi possível gerar o PDF: ' + (e?.message || e) + '\nO relatório será oferecido em HTML.');
          offerFile(new Blob([html], { type: 'text/html;charset=utf-8' }), base + '.html', 'text/html', 'Relatório', true);
        }
      } else {
        offerFile(new Blob([html], { type: 'text/html;charset=utf-8' }), base + '.html', 'text/html', 'Relatório', true);
      }
      callback('nativeShareStarted', 'report');
    } catch (e) { callback('nativeShareError', 'Não foi possível gerar/compartilhar o relatório.'); }
  }

  async function shareArchive(process, visitId, date) {
    try {
      const media = await mediaForVisit(visitId);
      if (!media.length) return callback('nativeShareError', 'Ainda não há fotos ou áudios nesta vistoria.');
      busy(true, 'Preparando fotos e áudios…');
      const zip = await makeZip([...mediaEntries(media), { name: 'LEIA-ME.txt', data: 'Acervo original da ficha de campo. A estrutura preserva Item > Ponto.\n' }]);
      busy(false);
      offerFile(zip, `${safe(process)}_Acervo_${safe(date)}_${safe(visitId)}.zip`, 'application/zip', 'Acervo');
      callback('nativeShareStarted', 'archive');
    } catch (e) { busy(false); callback('nativeShareError', 'Não foi possível montar o acervo: ' + (e?.message || e)); }
  }

  async function shareCompleteVisit(process, visitId, date, dataJson, rInt, rNone, rSel) {
    try {
      busy(true, 'Preparando a ficha completa…');
      const media = await mediaForVisit(visitId);
      const zip = await makeZip([
        { name: 'Dados/Dados_Ficha_Campo.json', data: dataJson },
        { name: 'Relatorios/01_Relatorio_INTERNO_Todas_as_Fotos.html', data: rInt },
        { name: 'Relatorios/02_Relatorio_CLIENTE_Sem_Fotos.html', data: rNone },
        { name: 'Relatorios/03_Relatorio_CLIENTE_Fotos_Selecionadas.html', data: rSel },
        { name: 'LEIA-ME.txt', data: 'Pacote completo da ficha de campo.\nInclui: dados JSON, relatório interno, relatório do cliente sem fotos, relatório do cliente com fotos selecionadas, todas as fotos, documentos e áudios existentes.\nEstrutura das mídias: Item > Ponto.\n' },
        ...mediaEntries(media)
      ]);
      busy(false);
      offerFile(zip, `${safe(process)}_Ficha_Campo_Completa_${safe(date)}_${safe(visitId)}.zip`, 'application/zip', 'Ficha completa');
      callback('nativeShareStarted', 'complete');
    } catch (e) { busy(false); callback('nativeShareError', 'Não foi possível montar a vistoria completa: ' + (e?.message || e)); }
  }

  /* ======================= mapa KMZ (V28/V30) ======================= */
  async function buildKmz(kml, photosJson) {
    const entries = [{ name: 'doc.kml', data: kml }];
    let arr = []; try { arr = JSON.parse(photosJson || '[]'); } catch (_) {}
    for (const p of arr) {
      try {
        const rec = await getMedia(p.path); if (!rec || !rec.blob) continue;
        const c = drawScaled(await loadImage(rec.blob), 1280);
        entries.push({ name: 'files/' + (p.name || rec.name), data: await toBlob(c, 0.8) });
      } catch (_) {}
    }
    return makeZip(entries, 'application/vnd.google-earth.kmz');
  }
  async function shareKmz(filename, kml, photosJson) {
    try {
      busy(true, 'Gerando o mapa…');
      const kmz = await buildKmz(kml, photosJson);
      busy(false);
      let nm = safe(filename); if (!/\.kmz$/i.test(nm)) nm += '.kmz';
      offerFile(kmz, nm, 'application/vnd.google-earth.kmz', 'Mapa (KMZ)');
      callback('nativeShareStarted', 'kmz');
    } catch (e) { busy(false); callback('nativeShareError', 'Não foi possível gerar o mapa (KMZ).'); }
  }
  let kmzForPackage = { kml: '', files: '[]' };
  function v30SetKmz(kml, files) { kmzForPackage = { kml: kml || '', files: files || '[]' }; }

  /* ======================= pacote "Compartilhar vistoria" (V25) ======================= */
  async function v25ExportPackage(folder, enterprise, visitId, dataJson, reportHtml, readme, share) {
    const k = kmzForPackage; kmzForPackage = { kml: '', files: '[]' };
    // No iPhone não existe a pasta pública Documentos: o pacote só é montado quando o usuário pede.
    if (!share) return callback('v25PackageDone', JSON.stringify({ ok: true, share: false, media: 0, publicPath: '' }));
    try {
      busy(true, 'Preparando o pacote da vistoria…');
      const media = await mediaForVisit(visitId);
      const entries = [
        { name: 'Dados_Vistoria.json', data: dataJson },
        { name: 'Relatorio_Vistoria.html', data: reportHtml },
        { name: 'LEIA-ME.txt', data: String(readme || '').replace(/Esta pasta é atualizada automaticamente[^\n]*\n/, 'No iPhone, este pacote é gerado quando você toca em Compartilhar vistoria.\n') }
      ];
      if (k.kml) { try { entries.push({ name: 'Mapa_Vistoria.kmz', data: await buildKmz(k.kml, k.files) }); } catch (_) {} }
      entries.push(...mediaEntries(media));
      const zip = await makeZip(entries);
      busy(false);
      callback('v25PackageDone', JSON.stringify({ ok: true, share: true, media: media.length, publicPath: '' }));
      offerFile(zip, safe(folder) + '.zip', 'application/zip', 'Pacote da vistoria');
    } catch (e) {
      busy(false);
      callback('v25PackageDone', JSON.stringify({ ok: false, share: true, error: String(e?.message || e) }));
    }
  }

  /* ======================= atualização do app ======================= */
  async function checkForUpdates() {
    if (navigator.onLine === false) return alert('Sem internet. Conecte-se e tente de novo.');
    try {
      const reg = await navigator.serviceWorker?.getRegistration();
      if (!reg) { location.reload(); return; }
      await reg.update();
      await sleep(1500);
      const w = reg.waiting || reg.installing;
      if (w) {
        busy(true, 'Atualizando o aplicativo…');
        navigator.serviceWorker.addEventListener('controllerchange', () => location.reload(), { once: true });
        try { w.postMessage('skipWaiting'); } catch (_) {}
        setTimeout(() => location.reload(), 4000);
      } else alert('Você já está com a versão mais recente.');
    } catch (e) { alert('Não foi possível verificar agora: ' + (e?.message || e)); }
  }

  /* ======================= interface "Android" para o app ======================= */
  window.Android = {
    backupState, loadStateBackup: () => stateBackup,
    getStampOptions: () => JSON.stringify(stampOpts()),
    setStampOptions: json => { try { const o = JSON.parse(json || '{}'), cur = stampOpts(); Object.keys(STAMP_DEF).forEach(k => { if (typeof o[k] === 'boolean') cur[k] = o[k]; }); setPref('stamp', JSON.stringify(cur)); } catch (_) {} },
    getReportFormat: reportFormat, setReportFormat: f => setPref('report_fmt', f === 'pdf' ? 'pdf' : 'html'),
    chooseLicenseFile, chooseFichaFile, deleteLicenseFiles,
    attachDocument, openDocument,
    takePhoto, startAudio, stopAudio, dictate, captureLocation,
    deletePhotoFiles, imageDataUrl, rotateImage, networkType, checkForUpdates,
    shareReport, shareArchive, shareCompleteVisit, shareKmz,
    v30SetKmz, v25ExportPackage,
    v25PendingPhotoResults: () => '[]', v25AckPhoto: () => {}
  };
  window.FC_IPHONE = { cache, getAllMedia, flushState, utmText, makeZip, cfg: CFG };

  /* ======================= partida =======================
     Os scripts do app ficam em espera (type="text/x-fc-defer") até a cópia de
     segurança e as miniaturas das fotos estarem carregadas. */
  async function boot() {
    try { await navigator.storage?.persist?.(); } catch (_) {}
    try { await preloadState(); } catch (e) { console.warn(e); }
    try { (await getAllMedia()).forEach(r => cache.set(r.path, r)); } catch (e) { console.warn('Mídias não carregadas', e); }
    for (const old of Array.from(document.querySelectorAll('script[type="text/x-fc-defer"]'))) {
      const s = document.createElement('script');
      for (const at of Array.from(old.attributes)) if (at.name !== 'type') s.setAttribute(at.name, at.value);
      s.textContent = old.textContent;
      old.replaceWith(s);
    }
    if ('serviceWorker' in navigator) navigator.serviceWorker.register('./sw.js').catch(e => console.warn('Service worker:', e));
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot, { once: true }); else boot();
})();
