#!/usr/bin/env python3
"""Gera a versão iPhone (PWA) a partir do index.html V31 do Android.

uso: build_iphone.py <v31.html> <assets_android_dir> <saida_dir> <modo: teste|oficial> <rotulo>

modo teste  : armazenamento próprio (não toca nos dados da versão oficial do engenheiro)
modo oficial: usa as mesmas chaves da versão oficial atual, para manter as fichas dele
"""
import json, os, re, shutil, sys

src, assets, out, mode, label = sys.argv[1:6]
here = os.path.dirname(os.path.abspath(__file__))
html = open(src, encoding='utf-8').read()

if mode == 'teste':
    cfg = dict(stateKey='ficha_campo_iphone_teste_v31', mediaDb='ficha_campo_iphone_teste_v31_media',
               stateDb='ficha_campo_iphone_teste_v31_state', prefKey='fc_iphone_teste')
    app_name, short = 'Ficha Campo iPhone TESTE V31', 'Ficha TESTE'
    cache_prefix = 'ficha-campo-iphone-teste-v31-'
else:
    cfg = dict(stateKey='ficha_campo_lavra_v01', mediaDb='ficha_campo_iphone_media_v01',
               stateDb='ficha_campo_iphone_state_v01', prefKey='fc_iphone')
    app_name, short = 'Ficha Campo', 'Ficha Campo'
    cache_prefix = 'ficha-campo-iphone-v'

def must(old, new, count=None):
    global html
    n = html.count(old)
    if n == 0 or (count is not None and n != count):
        sys.exit(f'trecho não encontrado ({n}x): {old[:80]}')
    html = html.replace(old, new)

# 1) armazenamento
must("const STORAGE='ficha_campo_lavra_v01'", f"const STORAGE={json.dumps(cfg['stateKey'])}", 1)

# 2) rótulo de versão
html, nlab = re.subn(r'v3\d — acompanhamento', label, html)
if not nlab:
    sys.exit('rótulo de versão não encontrado')

# 3) textos que só valem no Android
must("'<div class=\"tiny\">O pacote (zip, dados, relatório e LEIA-ME) fica em Documentos › Ficha_Campo_Orientacao_Lavra › '+esc(fCompany(f))+' › Vistorias.</div>'",
     "'<div class=\"tiny\">No iPhone, toque em Compartilhar vistoria para salvar o pacote (zip, dados, relatório, mapa e LEIA-ME) no app Arquivos, no Drive ou enviar.</div>'", 1)
html = html.replace("A foto ficou salva no aplicativo, mas a cópia independente em Documentos falhou.", "")
html = html.replace("disponível no aplicativo Android", "disponível no aplicativo")
html = html.replace("Fica em Documentos/Ficha_Campo_Orientacao_Lavra e é atualizado sozinho depois de 2 minutos sem mexer. O botão Compartilhar vistoria envia",
                    "No iPhone, o botão Compartilhar vistoria monta o pacote e envia")

# 4) scripts do app só rodam depois que a ponte carregar a cópia de segurança
n = 0
def defer(m):
    global n
    attrs = m.group(1)
    if 'src=' in attrs or 'type=' in attrs:
        return m.group(0)
    n += 1
    return f'<script type="text/x-fc-defer"{attrs}>'
html = re.sub(r'<script([^>]*)>', defer, html)
if n < 10:
    sys.exit(f'poucos scripts adiados: {n}')

head = ('<meta name="apple-mobile-web-app-capable" content="yes">\n'
        '<meta name="mobile-web-app-capable" content="yes">\n'
        '<meta name="apple-mobile-web-app-status-bar-style" content="default">\n'
        f'<meta name="apple-mobile-web-app-title" content="{short}">\n'
        '<link rel="manifest" href="./manifest.webmanifest">\n'
        '<link rel="apple-touch-icon" href="./icons/icon-180.png">\n'
        f'<script>window.FC_CFG={json.dumps(cfg)};</script>\n'
        '<script src="./pwa-bridge.js"></script>\n')
must('<meta name="theme-color" content="#ffffff">', '<meta name="theme-color" content="#ffffff">\n' + head, 1)

# saída
if os.path.exists(out):
    shutil.rmtree(out)
os.makedirs(os.path.join(out, 'icons'))
open(os.path.join(out, 'index.html'), 'w', encoding='utf-8').write(html)
shutil.copy(os.path.join(here, 'out', 'pwa-bridge.js'), out)
shutil.copy(os.path.join(here, 'out', 'html2pdf.bundle.min.js'), out)
shutil.copy(os.path.join(here, 'out', 'html2pdf.bundle.min.js.LICENSE.txt'), out)
shutil.copy(os.path.join(assets, 'rio_minas_logo_app.png'), out)
shutil.copytree(os.path.join(assets, 'logos'), os.path.join(out, 'logos'))
for ic in ('icon-180.png', 'icon-192.png', 'icon-512.png'):
    shutil.copy(os.path.join(here, 'icons', ic), os.path.join(out, 'icons', ic))
logos = sorted(f for f in os.listdir(os.path.join(out, 'logos')) if not f.endswith('.json'))
version = re.sub(r'[^0-9A-Za-z]+', '-', label).strip('-').lower()
sw = open(os.path.join(here, 'out', 'sw.js'), encoding='utf-8').read()
sw = (sw.replace('__CACHE_NAME__', cache_prefix + version)
        .replace('__CACHE_PREFIX__', cache_prefix)
        .replace('__LOGOS__', ', '.join(json.dumps('./logos/' + l) for l in logos)))
open(os.path.join(out, 'sw.js'), 'w', encoding='utf-8').write(sw)
manifest = {
    'name': app_name, 'short_name': short,
    'description': 'Ficha de campo offline — acompanhamento técnico de lavra.',
    'start_url': './index.html', 'scope': './', 'display': 'standalone',
    'background_color': '#ffffff', 'theme_color': '#ffffff', 'orientation': 'any',
    'icons': [{'src': './icons/icon-192.png', 'sizes': '192x192', 'type': 'image/png'},
              {'src': './icons/icon-512.png', 'sizes': '512x512', 'type': 'image/png'}]}
open(os.path.join(out, 'manifest.webmanifest'), 'w', encoding='utf-8').write(json.dumps(manifest, ensure_ascii=False, indent=2))
print(f'ok: {out} ({n} scripts adiados, {len(logos)} logos)')
