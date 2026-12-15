"""Bump ?v= of every docs/ js/css file that changed since BASE, everywhere it is referenced, and sw.js CACHE_NAME.
usage: python scripts/bump-assets.py <base-ref of the LIVE site> [--apply]"""
import re, subprocess, sys, pathlib
base, apply = sys.argv[1], '--apply' in sys.argv
git = lambda *a: subprocess.run(['git', *a], capture_output=True, text=True, encoding='utf-8').stdout
changed = [f[5:] for f in git('diff', '--name-only', '--diff-filter=M', base, '--', 'docs').split('\n') if re.search(r'\.(js|css)$', f) and f != 'docs/sw.js']
docs = pathlib.Path('docs')
targets = {p: p.read_bytes().decode('utf-8') for p in [*docs.glob('*.html'), docs / 'sw.js']}
for f in changed:
    live = re.search(r'(?<![\w/-])' + re.escape(f) + r'\?v=(\d+)', git('show', base + ':docs/sw.js') + git('show', base + ':docs/index.html') + git('show', base + ':docs/studio.html'))
    if not live: print('no versioned reference:', f); continue
    new = int(live[1]) + 1
    pat = re.compile(r'(?<![\w-])((?:\./)?' + re.escape(f) + r'\?v=)\d+')
    for p in targets: targets[p] = pat.sub(lambda m: m[1] + str(new), targets[p])
    print(f, live[1], '->', new)
n = int(re.search(r"ost-pwa-cache-v(\d+)", git('show', base + ':docs/sw.js'))[1]) + 1
sw = docs / 'sw.js'; targets[sw] = re.sub(r'ost-pwa-cache-v\d+', f'ost-pwa-cache-v{n}', targets[sw]); print('CACHE_NAME ->', n)
strip = lambda s: re.sub(r'<title>.*?</title>', '', s, flags=re.S)
assert strip(targets[docs / 'index.html']) == strip(targets[docs / 'markets.html']), 'index.html / markets.html differ'
for e in re.findall(r"'\./([^'?]+)(?:\?v=\d+)?'", targets[sw].split('];')[0]):
    if not (docs / e).exists() and e: print('PRECACHE MISSING FILE:', e)
if apply:
    for p, s in targets.items(): p.write_bytes(s.encode('utf-8'))
