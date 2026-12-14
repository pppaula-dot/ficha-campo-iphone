"""Simula o iPhone do engenheiro: usa a versão oficial antiga (v0.2.2), cria ficha e foto,
depois troca os arquivos pela versão oficial nova (V32) no MESMO endereço e confere que nada se perdeu."""
import os, shutil, subprocess, sys, time, json
from playwright.sync_api import sync_playwright

OLD, NEW, FICHA, IMG, OUT = sys.argv[1:6]
SITE = os.path.join(OUT, 'site'); APP = os.path.join(SITE, 'ficha-campo-iphone')
shutil.rmtree(OUT, ignore_errors=True); os.makedirs(APP)
for f in ['index.html', 'pwa-bridge.js', 'sw.js', 'manifest.webmanifest']:
    shutil.copy(os.path.join(OLD, f), APP)
shutil.copytree(os.path.join(OLD, 'icons'), os.path.join(APP, 'icons'))
srv = subprocess.Popen([sys.executable, '-m', 'http.server', '8766', '-d', SITE], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
time.sleep(1)
URL = 'http://localhost:8766/ficha-campo-iphone/index.html'
fails = []
def check(c, m):
    print(('OK   ' if c else 'FALHA') + ' ' + m)
    if not c: fails.append(m)

with sync_playwright() as p:
    b = p.chromium.launch()
    ctx = b.new_context(viewport={'width': 390, 'height': 844}, is_mobile=True, has_touch=True,
                        geolocation={'latitude': -20.85, 'longitude': -41.11}, permissions=['geolocation'])
    pg = ctx.new_page(); errors = []
    pg.on('pageerror', lambda e: errors.append(str(e)))
    pg.on('dialog', lambda d: d.accept())
    pg.route('https://**', lambda r: r.abort())
    # ---------- versão antiga ----------
    pg.goto(URL); pg.wait_for_timeout(2500)
    pg.evaluate("t => window.nativeFichaImported(t)", open(FICHA, encoding='utf-8').read()); pg.wait_for_timeout(800)
    fid = pg.evaluate("Object.keys(db.forms)[0]")
    check(bool(fid), 'versão antiga: ficha importada')
    pg.evaluate(f"(()=>{{const f=db.forms['{fid}'];f.meta.locality='CAMPO ANTIGO';f.sections[1].notes='anotação antiga';touch(f)}})()")
    pg.evaluate(f"go('section',{{formId:'{fid}',section:1}})"); pg.wait_for_timeout(600)
    with pg.expect_file_chooser() as fc:
        pg.locator('button:has-text("Adicionar foto")').first.click()
    fc.value.set_files(IMG); pg.wait_for_timeout(5000)
    old_photos = pg.evaluate(f"(db.forms['{fid}'].sections[1].photos||[]).map(p=>p.path)")
    check(len(old_photos) == 1, f'versão antiga: foto tirada ({old_photos})')
    pg.wait_for_timeout(500)
    sw_old = pg.evaluate("navigator.serviceWorker.controller ? 'sim' : 'não'")
    print('   service worker antigo controlando:', sw_old)
    # ---------- publica a nova por cima ----------
    for f in os.listdir(NEW):
        s, d = os.path.join(NEW, f), os.path.join(APP, f)
        if os.path.isdir(s): shutil.rmtree(d, ignore_errors=True); shutil.copytree(s, d)
        else: shutil.copy(s, d)
    # 1ª abertura: o SW antigo ainda pode servir a cópia antiga; o novo se instala
    pg.reload(); pg.wait_for_timeout(4000)
    v1 = 'iPhone V32' in pg.content()
    print('   1ª abertura após publicar já mostra V32:', v1)
    pg.reload(); pg.wait_for_timeout(4000)
    if 'iPhone V32' not in pg.content():
        pg.reload(); pg.wait_for_timeout(4000)
    check('iPhone V32' in pg.content(), 'versão nova carregou (até a 2ª/3ª abertura)')
    check(pg.evaluate(f"!!db.forms['{fid}']"), 'ficha antiga continua lá')
    check(pg.evaluate(f"db.forms['{fid}'].meta.locality") == 'CAMPO ANTIGO', 'dados digitados continuam')
    np = pg.evaluate(f"(db.forms['{fid}'].sections[1].photos||[]).map(p=>p.path)")
    check(np == old_photos, 'foto antiga continua na ficha')
    check(bool(pg.evaluate(f"Android.imageDataUrl({json.dumps(old_photos[0] if old_photos else '')},700)")), 'miniatura da foto antiga aparece')
    # foto nova na versão nova
    pg.evaluate(f"go('section',{{formId:'{fid}',section:1}})"); pg.wait_for_timeout(500)
    with pg.expect_file_chooser() as fc:
        pg.locator('button:has-text("Adicionar foto")').first.click()
    fc.value.set_files(IMG); pg.wait_for_timeout(5000)
    check(pg.evaluate(f"db.forms['{fid}'].sections[1].photos.length") == 2, 'foto nova entra junto com a antiga')
    pg.evaluate("FC_IPHONE.flushState()"); pg.wait_for_timeout(300)
    pg.reload(); pg.wait_for_timeout(3500)
    check(pg.evaluate(f"db.forms['{fid}'].sections[1].photos.length") == 2, 'após reabrir: as duas fotos continuam')
    caches = pg.evaluate("caches.keys()")
    print('   caches:', caches)
    check(not any(k == 'ficha-campo-iphone-v0.2.2' for k in caches), 'cache antigo removido')
    errs = [e for e in errors]
    check(not errs, 'sem erros: ' + ' | '.join(errs[:3]))
    b.close()
srv.terminate()
print('\nRESULTADO:', 'TUDO OK' if not fails else f'{len(fails)} FALHA(S)')
