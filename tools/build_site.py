"""Assemble the encrypted per-project viewer site.

usage: python3 build_site.py <drive_files.json> <out_dir> <state.json> <site_dir>
- drive_files.json: [{id,title,ext,project,sub,modified}]  (files to publish)
- out_dir/<id>/: model.glb, model.usdz, thumb.png, meta.json   (from convert.py)
- state.json: secrets + slugs; created/updated in place. NEVER commit it.
"""
import sys, os, json, secrets, hashlib, base64, shutil, re
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

ITER = 300000
TPL = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'site_tpl')
ALPH = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'


def new_password():
    s = ''.join(secrets.choice(ALPH) for _ in range(12))
    return f'{s[:4]}-{s[4:8]}-{s[8:]}'


def norm(pw):
    return re.sub(r'[^A-Z0-9]', '', pw.upper())


def key_for(p):
    return hashlib.pbkdf2_hmac('sha256', norm(p['password']).encode(), base64.b64decode(p['salt']), ITER, 32)


def enc(key, data):
    iv = secrets.token_bytes(12)
    return iv + AESGCM(key).encrypt(iv, data, None)


def admin_digest(state):
    lines = ''.join(f"{n}\t{state['projects'][n]['slug']}\t{state['projects'][n]['password']}\t{state['projects'][n]['salt']}\n"
                    for n in sorted(state.get('projects', {})))
    a = state['admin']
    return hashlib.sha256((lines + a['password'] + '\t' + a['salt']).encode()).hexdigest()


def sync_admin(state, site):
    """admin/admin.enc for the phone admin page (same format as the PC helper writes).
    The PC helper creates state['admin'] (master password); without it there is nothing to do."""
    a = state.get('admin')
    if not a:
        return 'no master password yet'
    path = os.path.join(site, 'admin', 'admin.enc')
    digest = admin_digest(state)
    if a.get('digest') == digest and os.path.exists(path):
        return 'unchanged'
    projects = [dict(name=n, slug=p['slug'], password=p['password'], key=base64.b64encode(key_for(p)).decode())
                for n, p in sorted(state.get('projects', {}).items())]
    import datetime
    payload = json.dumps({'v': 1, 'updated': datetime.datetime.utcnow().isoformat(timespec='seconds') + 'Z',
                          'projects': projects}, ensure_ascii=False).encode()
    salt = base64.b64decode(a['salt'])
    key = hashlib.pbkdf2_hmac('sha256', norm(a['password']).encode(), salt, ITER, 32)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    open(path, 'wb').write(salt + enc(key, payload))
    a['digest'] = digest
    return f'updated ({len(projects)} projects)'


def main(files_json, out_dir, state_json, site):
    files = json.load(open(files_json))
    state = json.load(open(state_json)) if os.path.exists(state_json) else {'projects': {}, 'models': {}}
    os.makedirs(site, exist_ok=True)
    # static shell
    shutil.copy(os.path.join(TPL, 'index.html'), os.path.join(site, 'index.html'))
    shutil.copytree(os.path.join(TPL, 'assets'), os.path.join(site, 'assets'), dirs_exist_ok=True)
    shutil.copytree(os.path.join(TPL, 'admin'), os.path.join(site, 'admin'), dirs_exist_ok=True)
    mvjs = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'model-viewer.min.js')
    shutil.copy(mvjs, os.path.join(site, 'assets', 'model-viewer.min.js'))
    open(os.path.join(site, '.nojekyll'), 'w').close()
    tpl = open(os.path.join(TPL, 'project.html'), encoding='utf-8').read()

    by_project = {}
    skipped = []
    for f in files:
        fresh = os.path.exists(os.path.join(out_dir, f['id'], 'model.glb'))
        ms = state['models'].get(f['id'])
        p = state['projects'].get(f['project'])
        reusable = (ms and p and ms.get('project') == f['project'] and ms.get('modified') == f['modified']
                    and ms.get('meta') and all(os.path.exists(os.path.join(site, 'p', p['slug'], 'm', f"{ms['slug']}.{k}.enc"))
                                               for k in ('glb', 'usdz', 'png')))
        if not fresh and not reusable:
            skipped.append(f['title'])
            continue
        f['_fresh'] = fresh
        by_project.setdefault(f['project'], []).append(f)

    report = {}
    for pname, fs in by_project.items():
        p = state['projects'].get(pname)
        if not p:
            p = state['projects'][pname] = dict(slug=secrets.token_hex(6), password=new_password(),
                                                 salt=base64.b64encode(secrets.token_bytes(16)).decode())
        key = key_for(p)
        pdir = os.path.join(site, 'p', p['slug'])
        os.makedirs(os.path.join(pdir, 'm'), exist_ok=True)
        cfg = json.dumps({'salt': p['salt'], 'iter': ITER})
        open(os.path.join(pdir, 'index.html'), 'w', encoding='utf-8').write(tpl.replace('__CFG__', cfg))

        titles = {}
        for f in fs:
            stem = f['title'].rsplit('.', 1)[0]
            titles.setdefault((f['sub'], stem), []).append(f)
        models = []
        written = 0
        for f in sorted(fs, key=lambda f: (f['sub'] != '', f['sub'], f['title'].lower())):
            ms = state['models'].get(f['id'])
            if not ms or ms.get('project') != pname:
                ms = state['models'][f['id']] = dict(slug=secrets.token_hex(8), project=pname, modified=None)
            src = os.path.join(out_dir, f['id'])
            targets = {'glb': 'model.glb', 'usdz': 'model.usdz', 'png': 'thumb.png'}
            if f['_fresh']:
                meta = json.load(open(os.path.join(src, 'meta.json')))
                ms['meta'] = meta
            else:
                meta = ms['meta']
            stale = f['_fresh'] and (ms.get('modified') != f['modified'] or not all(
                os.path.exists(os.path.join(pdir, 'm', f"{ms['slug']}.{k}.enc")) for k in targets))
            if stale:
                for k, fn in targets.items():
                    data = open(os.path.join(src, fn), 'rb').read()
                    open(os.path.join(pdir, 'm', f"{ms['slug']}.{k}.enc"), 'wb').write(enc(key, data))
                ms['modified'] = f['modified']
                written += 1
            stem = f['title'].rsplit('.', 1)[0]
            title = stem if len(titles[(f['sub'], stem)]) == 1 else f"{stem} ({f['ext'].upper()})"
            models.append(dict(slug=ms['slug'], title=title, group=f['sub'] or '', size_mm=meta['size_mm'],
                               updated=f['modified'][:10]))
        # models the PC helper published straight from SolidCraft (state['local'])
        have = {m['slug'] for m in models}
        for lk, lm in state.get('local', {}).items():
            if lm.get('project') != pname or lm.get('slug') in have:
                continue
            if not os.path.exists(os.path.join(pdir, 'm', f"{lm['slug']}.glb.enc")):
                continue
            models.append(dict(slug=lm['slug'], title=lm.get('title', lk), group=lm.get('group', ''),
                               size_mm=lm.get('size_mm'), updated=str(lm.get('updated', ''))[:10]))
        models.sort(key=lambda m: (m['group'] != '', m['group'], m['title'].lower()))
        catalog = {'project': pname, 'models': models}
        open(os.path.join(pdir, 'catalog.enc'), 'wb').write(enc(key, json.dumps(catalog, ensure_ascii=False).encode()))
        # drop encrypted files of models no longer listed in this project
        keep = {m['slug'] for m in models}
        for fn in os.listdir(os.path.join(pdir, 'm')):
            if fn.split('.')[0] not in keep:
                os.remove(os.path.join(pdir, 'm', fn))
        report[pname] = dict(slug=p['slug'], password=p['password'], models=len(models), updated=written)

    # projects whose folder no longer has any publishable file: leave pages as they are
    report['_admin'] = sync_admin(state, site)
    json.dump(state, open(state_json, 'w'), ensure_ascii=False, indent=1)
    report['_skipped_not_converted'] = skipped
    print(json.dumps(report, ensure_ascii=False, indent=1))


if __name__ == '__main__':
    main(*sys.argv[1:5])
