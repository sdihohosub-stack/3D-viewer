"""Daily update helper for the encrypted 3D viewer.

  python3 daily.py plan  <search_result.json> <state.json> <work_dir>
      Reads a Google Drive search result (files under DAILY 3D DESIGN, incl. folders),
      writes <work_dir>/drive_files.json and prints JSON {download:[...], too_big:[...]}.
  python3 daily.py build <state.json> <work_dir> <site_dir>
      Converts every <work_dir>/src/<fileId>.<ext>, renders thumbnails,
      rebuilds the site incrementally and prints the build report.
"""
import sys, os, json, subprocess, glob

ROOT_FOLDER = '1JlvKv8WjZ_DwlmNvc4B2gs8rW4TXUWtW'
EXTS = ('step', 'stp', 'iges', 'igs', 'stl', '3mf', 'obj', 'glb')
LIMIT = 10_000_000  # Drive connector download limit
HERE = os.path.dirname(os.path.abspath(__file__))


def load_search(path):
    d = json.load(open(path))
    if isinstance(d, list):  # persisted tool output: [{"type":"text","text":"..."}]
        d = json.loads(d[0]['text'])
    return d['files']


def recover(state, files, site):
    """The cloud job cannot write the state file on Google Drive, so the copy it reads can lag behind
    what is already published. Rebuild the missing pieces from the site itself before planning:
    projects from admin/admin.enc (master password in state['admin']), model slugs from each catalog.
    Without this, a lagging state would give published projects a new link and password."""
    import base64, hashlib, re
    sys.path.insert(0, HERE)
    from build_site import norm, key_for, ITER
    from cryptography.hazmat.primitives.ciphers.aead import AESGCM
    a = state.get('admin')
    path = os.path.join(site, 'admin', 'admin.enc')
    if not a or not os.path.exists(path):
        return {}
    raw = open(path, 'rb').read()
    try:
        key = hashlib.pbkdf2_hmac('sha256', norm(a['password']).encode(), raw[:16], ITER, 32)
        listed = json.loads(AESGCM(key).decrypt(raw[16:28], raw[28:], None))['projects']
    except Exception as e:
        return {'error': f'admin.enc: {e}'}
    have = {p['slug'] for p in state['projects'].values()}
    known = {m['slug'] for m in state['models'].values() if m.get('slug')} | \
            {m.get('slug') for m in state.get('local', {}).values()}
    rep = {'projects': [], 'models': 0}
    for r in listed:
        pdir = os.path.join(site, 'p', r['slug'])
        if not os.path.exists(os.path.join(pdir, 'catalog.enc')):
            continue
        if r['slug'] not in have:
            if r['name'] in state['projects']:
                continue  # same name, different link: keep what the state file says
            m = re.search(r'"salt"\s*:\s*"([^"]+)"', open(os.path.join(pdir, 'index.html'), encoding='utf-8').read())
            p = dict(slug=r['slug'], password=r['password'], salt=m.group(1)) if m else None
            if not p or base64.b64encode(key_for(p)).decode() != r['key']:
                continue
            state['projects'][r['name']] = p
            rep['projects'].append(r['name'])
        name = next(n for n, p in state['projects'].items() if p['slug'] == r['slug'])
        c = open(os.path.join(pdir, 'catalog.enc'), 'rb').read()
        cat = json.loads(AESGCM(key_for(state['projects'][name])).decrypt(c[:12], c[12:], None))
        cand = [f for f in files if f['project'] == name]
        for m in cat['models']:
            if m['slug'] in known:
                continue
            hits = [f for f in cand if (f['sub'] or '') == m['group'] and m['title'] in (
                f['title'].rsplit('.', 1)[0], f"{f['title'].rsplit('.', 1)[0]} ({f['ext'].upper()})")]
            if len(hits) != 1 or (state['models'].get(hits[0]['id']) or {}).get('slug'):
                continue
            if not all(os.path.exists(os.path.join(pdir, 'm', f"{m['slug']}.{k}.enc")) for k in ('glb', 'usdz', 'png')):
                continue
            f = hits[0]
            # same day as published → treat as unchanged; otherwise convert again
            mod = f['modified'] if f['modified'][:10] == str(m.get('updated', ''))[:10] else m.get('updated')
            old = state['models'].get(f['id'], {})
            old.pop('too_big', None)
            state['models'][f['id']] = dict(old, slug=m['slug'], project=name, modified=mod,
                                            meta={'size_mm': m['size_mm']})
            rep['models'] += 1
    return rep


def plan(search_path, state_path, work):
    os.makedirs(work, exist_ok=True)
    fs = load_search(search_path)
    state = json.load(open(state_path)) if os.path.exists(state_path) else {'projects': {}, 'models': {}}
    byid = {f['id']: f for f in fs}
    out = []
    for f in fs:
        if f['mimeType'].endswith('folder'):
            continue
        ext = (f.get('fileExtension') or f['title'].rsplit('.', 1)[-1]).lower()
        if ext not in EXTS:
            continue
        p, x = [], f
        while x.get('parentId') != ROOT_FOLDER and x.get('parentId') in byid:
            x = byid[x['parentId']]; p.append(x['title'])
        p = list(reversed(p))
        if not p or p[0].startswith('_'):
            continue  # files directly in the root folder have no project; '_…' folders are internal
        stem = f['title'].rsplit('.', 1)[0]
        if stem.endswith('_3D뷰어'):
            stem = stem[:-len('_3D뷰어')]
        if f"{p[0]}/{'/'.join(p[1:])}/{stem}" in state.get('local', {}):
            continue  # published straight from SolidCraft by the PC helper
        out.append(dict(id=f['id'], title=f['title'], ext=ext, size=int(f.get('fileSize', 0)),
                        project=p[0], sub='/'.join(p[1:]), modified=f['modifiedTime']))
    json.dump(out, open(os.path.join(work, 'drive_files.json'), 'w'), ensure_ascii=False, indent=1)
    state.setdefault('local', {})
    recovered = recover(state, out, os.path.dirname(HERE))
    need, big = [], []
    for f in out:
        ms = state['models'].get(f['id'])
        if ms and ms.get('modified') == f['modified'] and ms.get('project') == f['project'] and ms.get('meta'):
            continue
        if ms and ms.get('failed') == f['modified']:
            continue
        item = dict(id=f['id'], ext=f['ext'], title=f['title'], project=f['project'], size=f['size'])
        if f['size'] > LIMIT:
            if not (ms and ms.get('too_big') == f['modified']):
                big.append(item)
                state['models'].setdefault(f['id'], {})['too_big'] = f['modified']
        else:
            need.append(item)
    json.dump(state, open(state_path, 'w'), ensure_ascii=False, indent=1)
    print(json.dumps({'download': need, 'too_big_new': big, 'recovered_from_site': recovered},
                     ensure_ascii=False, indent=1))


def build(state_path, work, site):
    srcs = sorted(glob.glob(os.path.join(work, 'src', '*.*')))
    failed = []
    for s in srcs:
        fid = os.path.basename(s).split('.')[0]
        out = os.path.join(work, 'out', fid)
        p = subprocess.run([sys.executable, os.path.join(HERE, 'convert.py'), s, out],
                           capture_output=True, text=True, timeout=1200)
        if p.returncode:
            failed.append(fid)
            subprocess.run(['rm', '-rf', out])
    subprocess.run(['bash', os.path.join(HERE, 'thumbs.sh'), os.path.join(work, 'out')], check=False)
    if failed and os.path.exists(state_path):
        st = json.load(open(state_path))
        files = {f['id']: f for f in json.load(open(os.path.join(work, 'drive_files.json')))}
        for fid in failed:
            st['models'].setdefault(fid, {})['failed'] = files.get(fid, {}).get('modified')
        json.dump(st, open(state_path, 'w'), ensure_ascii=False, indent=1)
    p = subprocess.run([sys.executable, os.path.join(HERE, 'build_site.py'), os.path.join(work, 'drive_files.json'),
                        os.path.join(work, 'out'), state_path, site], capture_output=True, text=True)
    print(p.stdout or p.stderr)
    print(json.dumps({'conversion_failed': failed}))


if __name__ == '__main__':
    if sys.argv[1] == 'plan':
        plan(*sys.argv[2:5])
    else:
        build(*sys.argv[2:5])
