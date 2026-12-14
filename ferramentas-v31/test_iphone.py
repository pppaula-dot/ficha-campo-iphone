"""Teste de ponta a ponta da versão iPhone (Chromium com tela de iPhone)."""
import io, json, os, sys, time, zipfile, subprocess
from playwright.sync_api import sync_playwright

ROOT = sys.argv[1]           # pasta servida (contém teste-v31/)
FICHA = sys.argv[2]          # arquivo .ficha
IMG = sys.argv[3]            # foto jpg
PDF = sys.argv[4]            # documento pdf
OUT = sys.argv[5]            # pasta de saída para downloads/prints
os.makedirs(OUT, exist_ok=True)
srv = subprocess.Popen([sys.executable, '-m', 'http.server', '8765', '-d', ROOT], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
time.sleep(1)
URL = 'http://localhost:8765/teste-v31/index.html'
fails, errors = [], []
def check(cond, msg):
    print(('OK   ' if cond else 'FALHA') + ' ' + msg)
    if not cond: fails.append(msg)

with sync_playwright() as p:
    b = p.chromium.launch(executable_path='/opt/pw-browsers/chromium-1243/chrome-linux/chrome' if os.path.exists('/opt/pw-browsers/chromium-1243/chrome-linux/chrome') else None)
    ctx = b.new_context(viewport={'width': 390, 'height': 844}, device_scale_factor=2, is_mobile=True, has_touch=True,
                        geolocation={'latitude': -20.8489, 'longitude': -41.1129, 'accuracy': 8}, permissions=['geolocation'], accept_downloads=True)
    pg = ctx.new_page()
    pg.on('pageerror', lambda e: errors.append(str(e)))
    pg.on('console', lambda m: m.type == 'error' and errors.append(m.text))
    dialogs = []
    def on_dialog(d):
        dialogs.append(d.message); d.accept()
    pg.on('dialog', on_dialog)
    # rede externa (avisos / nominatim) bloqueada: simula campo sem internet para esses serviços
    pg.route('https://nominatim.openstreetmap.org/**', lambda r: r.fulfill(status=200, body=json.dumps({'address': {'town': 'Cachoeiro de Itapemirim', 'state': 'Espírito Santo'}}), headers={'content-type': 'application/json'}))
    FICHAS = '/home/claude/fc/fichas/'
    def raw(route):
        u = route.request.url
        if '/fichas/' in u:
            rel = __import__('urllib.parse').parse.unquote(u.split('/fichas/', 1)[1].split('?')[0])
            fp = os.path.join(FICHAS, rel)
            if os.path.isfile(fp):
                return route.fulfill(status=200, body=open(fp, 'rb').read(), headers={'access-control-allow-origin': '*'})
        route.abort()
    pg.route('https://raw.githubusercontent.com/**', raw)

    pg.goto(URL); pg.wait_for_timeout(3000)
    check(pg.evaluate('typeof Android.takePhoto') == 'function', 'ponte carregada')
    check(pg.locator('text=Importar ficha').count() > 0, 'tela inicial aparece')
    check('iPhone TESTE V3' in pg.content(), 'rótulo TESTE visível')
    pg.screenshot(path=f'{OUT}/01_inicio.png')

    # importação
    with pg.expect_file_chooser() as fc:
        pg.locator('text=Importar ficha').first.click()
    fc.value.set_files(FICHA); pg.wait_for_timeout(1500)
    check(any('importada' in d for d in dialogs), 'ficha importada: ' + ' | '.join(dialogs[-1:]))
    check(pg.evaluate("route.screen") == 'header', 'abre o cabeçalho da ficha importada')
    form_id = pg.evaluate('route.formId')

    # lista "Fichas disponíveis" dentro do app (V32)
    pg.evaluate("go('home')"); pg.wait_for_timeout(300)
    nforms = pg.evaluate("Object.keys(db.forms).length")
    pg.locator('button:has-text("Fichas disponíveis")').first.click(); pg.wait_for_timeout(1500)
    check(pg.locator('.v32It').count() > 0, f'lista de fichas aparece ({pg.locator(".v32It").count()} fichas)')
    pg.screenshot(path=f'{OUT}/01b_lista_fichas.png')
    pg.locator('.v32It').first.click(); pg.wait_for_timeout(2500)
    check(pg.evaluate("Object.keys(db.forms).length") == nforms + 1, 'ficha importada pela lista')
    pg.evaluate("go('home')"); pg.wait_for_timeout(300)

    # ficha inválida dá mensagem detalhada
    bad = os.path.join(OUT, 'ruim.ficha'); open(bad, 'w').write(json.dumps({'file_type': 'outra', 'sections': {}}))
    pg.evaluate("go('home')")
    with pg.expect_file_chooser() as fc:
        pg.locator('text=Importar ficha').first.click()
    fc.value.set_files(bad); pg.wait_for_timeout(800)
    check(any('file_type recebido' in d for d in dialogs), 'erro de ficha mostra detalhes')

    # foto
    pg.evaluate(f"go('grid',{{formId:'{form_id}'}})"); pg.wait_for_timeout(400)
    pg.evaluate(f"go('section',{{formId:'{form_id}',section:1}})"); pg.wait_for_timeout(400)
    with pg.expect_file_chooser() as fc:
        pg.locator('button:has-text("Adicionar foto")').first.click()
    fc.value.set_files(IMG); pg.wait_for_timeout(6000)
    photos = pg.evaluate(f"db.forms['{form_id}'].sections[1].photos")
    check(len(photos) == 1, f'foto registrada na ficha ({len(photos)})')
    if photos:
        ph = photos[0]
        check(ph.get('stampApplied') is True, 'carimbo aplicado')
        check(abs(ph.get('latitude', 0) + 20.8489) < 1e-3, 'GPS gravado na foto')
        check(ph.get('location') == 'Cachoeiro de Itapemirim - Espírito Santo', 'cidade no carimbo: ' + str(ph.get('location')))
        check(f'/{form_id}/' in ph['path'], 'caminho da foto ligado à vistoria')
        check(pg.locator('.thumb img').count() >= 1, 'miniatura aparece')
        data = pg.evaluate(f"Android.imageDataUrl({json.dumps(ph['path'])},1200)")
        open(f'{OUT}/foto_carimbo.jpg', 'wb').write(__import__('base64').b64decode(data.split(',')[1]))
    pg.screenshot(path=f'{OUT}/02_item_foto.png', full_page=True)

    # documento
    with pg.expect_file_chooser() as fc:
        pg.locator('button:has-text("Anexar documento")').first.click()
    fc.value.set_files(PDF); pg.wait_for_timeout(1500)
    st = json.dumps(pg.evaluate(f"db.forms['{form_id}'].sections[1]"))
    check('_Doc_01' in st and '.pdf' in st, 'documento anexado no item')

    # assinatura com o dedo existe
    check(pg.evaluate("!!document.getElementById('V30_ASSINATURA_JS')||typeof window.v30Sign!=='undefined'") or 'assin' in pg.content().lower(), 'módulo de assinatura presente')

    # recarregar: dados e miniaturas continuam
    pg.evaluate('FC_IPHONE.flushState()'); pg.wait_for_timeout(500)
    pg.reload(); pg.wait_for_timeout(3000)
    check(pg.evaluate(f"!!db.forms['{form_id}'] && db.forms['{form_id}'].sections[1].photos.length===1"), 'após reabrir: ficha e foto continuam')

    # localStorage perdido/cheio: recupera do IndexedDB
    pg.evaluate("localStorage.removeItem(FC_CFG.stateKey)"); pg.reload(); pg.wait_for_timeout(3000)
    check(pg.evaluate(f"!!db.forms['{form_id}']"), 'sem localStorage: ficha recuperada da cópia de segurança')

    # cópia antiga no localStorage não vence a mais nova
    pg.evaluate(f"(()=>{{const f=db.forms['{form_id}'];f.meta.locality='NOVO';touch(f)}})()"); pg.wait_for_timeout(1200)
    pg.evaluate("FC_IPHONE.flushState()"); pg.wait_for_timeout(300)
    pg.evaluate(f"(()=>{{const x=JSON.parse(localStorage.getItem(FC_CFG.stateKey));x.forms['{form_id}'].meta.locality='VELHO';localStorage.setItem(FC_CFG.stateKey,JSON.stringify(x));localStorage.setItem(FC_CFG.stateKey+'__at','1')}})()")
    pg.reload(); pg.wait_for_timeout(3000)
    check(pg.evaluate(f"db.forms['{form_id}'].meta.locality") == 'NOVO', 'vale sempre a cópia mais nova')

    # não mistura com a versão oficial
    check(pg.evaluate("localStorage.getItem('ficha_campo_lavra_v01')") is None, 'não grava no armazenamento da versão oficial')

    # compartilhar vistoria (pacote com KMZ)
    pg.evaluate(f"go('grid',{{formId:'{form_id}'}})"); pg.wait_for_timeout(500)
    pg.screenshot(path=f'{OUT}/03_grade.png', full_page=True)
    pg.locator('button:has-text("Compartilhar vistoria")').first.click(); pg.wait_for_timeout(3000)
    check(pg.locator('#fcShareV31').count() == 1, 'aviso "pacote pronto" aparece')
    pg.screenshot(path=f'{OUT}/04_pacote.png')
    with pg.expect_download() as dl:
        pg.locator('#fcShareV31 button[data-a="share"]').click()
    path = f'{OUT}/pacote.zip'; dl.value.save_as(path)
    z = zipfile.ZipFile(path); names = z.namelist(); print('   zip:', names)
    check(z.testzip() is None, 'zip íntegro')
    check('Dados_Vistoria.json' in names and 'Relatorio_Vistoria.html' in names, 'zip tem dados e relatório')
    check(any(n.startswith('Fotos/') and n.endswith('.jpg') for n in names), 'zip tem a foto')
    check(any(n.endswith('.pdf') for n in names), 'zip tem o documento')
    check('Mapa_Vistoria.kmz' in names, 'zip tem o mapa KMZ')
    rep = z.read('Relatorio_Vistoria.html').decode()
    check('data:image/jpeg' in rep, 'relatório traz a foto')
    pg.evaluate("document.getElementById('fcShareV31')&&document.getElementById('fcShareV31').remove()")

    # KMZ avulso
    btn = pg.locator('button:has-text("Exportar mapa (KMZ)")')
    if btn.count():
        btn.first.click(); pg.wait_for_timeout(2500)
        with pg.expect_download() as dl:
            pg.locator('#fcShareV31 button[data-a="share"]').click()
        kp = f'{OUT}/mapa.kmz'; dl.value.save_as(kp)
        kz = zipfile.ZipFile(kp).namelist(); print('   kmz:', kz)
        check('doc.kml' in kz and any(n.startswith('files/') for n in kz), 'KMZ com mapa e foto')
    else:
        check(False, 'botão Exportar mapa (KMZ) presente')

    # relatório em PDF gerado no app
    pg.evaluate("document.getElementById('fcShareV31')&&document.getElementById('fcShareV31').remove()")
    pg.evaluate("Android.setReportFormat('pdf')")
    check(pg.evaluate("Android.getReportFormat()") == 'pdf', 'formato PDF guardado')
    pg.evaluate(f"go('grid',{{formId:'{form_id}'}})"); pg.wait_for_timeout(500)
    pg.locator('button:has-text("Interno — todas as fotos")').first.click()
    pg.wait_for_selector('#fcShareV31', timeout=90000)
    with pg.expect_download() as dl:
        pg.locator('#fcShareV31 button[data-a="share"]').click()
    pdfp = f'{OUT}/relatorio.pdf'; dl.value.save_as(pdfp)
    head = open(pdfp, 'rb').read(5)
    check(head == b'%PDF-', 'relatório PDF gerado')
    try:
        out = subprocess.run(['pdfinfo', pdfp], capture_output=True, text=True).stdout
        print('   ' + ' | '.join(l for l in out.splitlines() if l.startswith(('Pages', 'Page size', 'File size'))))
        subprocess.run(['pdftoppm', '-r', '50', '-png', pdfp, f'{OUT}/pdfpag'])
    except Exception as e:
        print('   (sem pdfinfo)', e)
    pg.evaluate("document.getElementById('fcShareV31')&&document.getElementById('fcShareV31').remove()")
    pg.evaluate("Android.setReportFormat('html')")

    errs = [e for e in errors if 'raw.githubusercontent' not in e and 'ERR_FAILED' not in e]
    check(not errs, 'sem erros de JavaScript: ' + ' | '.join(errs[:5]))
    b.close()
srv.terminate()
print('\nRESULTADO:', 'TUDO OK' if not fails else f'{len(fails)} FALHA(S)')
sys.exit(1 if fails else 0)
