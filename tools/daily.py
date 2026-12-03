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
    print(json.dumps({'download': need, 'too_big_new': big}, ensure_ascii=False, indent=1))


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
