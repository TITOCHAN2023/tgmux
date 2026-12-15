#!/usr/bin/env python3
"""Copy botmux sources into tgmux's src/adapters/ tree (see THIRD_PARTY_NOTICES.md).

usage: port.py [--dry] <botmux-src-relative paths...>
Rewrites relative imports to the new layout and prints imports that resolve to files
neither ported nor stubbed yet (with the imported names), so stubs can be written.
"""
import os, re, sys
BOTMUX = os.environ.get('BOTMUX_SRC', os.path.expanduser('~/cc/tgmux-ref/botmux/src'))
TG = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..', 'src')
TG = os.path.normpath(TG)

def mapped(p):
    p = os.path.normpath(p)
    if p.startswith('adapters/'):
        return 'adapters/' + p[len('adapters/'):]
    if p.startswith('cli/'):
        return 'adapters/botmux-cli/' + p[len('cli/'):]
    return 'adapters/' + p

IMP = re.compile(r"""((?:\bfrom|\bimport)\s*\(?\s*)(['"])(\.{1,2}/[^'"]+)\2""")

def target_of(src_rel, spec):
    t = os.path.normpath(os.path.join(os.path.dirname(src_rel), spec))
    return t

def to_ts(t):
    if t.endswith('.js'): return t[:-3] + '.ts'
    if t.endswith('.mjs') or t.endswith('.json') or t.endswith('.ts'): return t
    return t + '.ts'

def rewrite(src_rel, text, missing):
    new_rel = mapped(src_rel)
    def sub(m):
        spec = m.group(3)
        tgt = target_of(src_rel, spec)
        tgt_new = mapped(tgt)
        rel = os.path.relpath(tgt_new, os.path.dirname(new_rel))
        if not rel.startswith('.'): rel = './' + rel
        ts = to_ts(tgt_new)
        if not os.path.exists(os.path.join(TG, ts)):
            missing.setdefault(to_ts(tgt), set()).add(src_rel)
        return m.group(1) + m.group(2) + rel + m.group(2)
    return IMP.sub(sub, text)

def main():
    args = sys.argv[1:]
    dry = '--dry' in args
    args = [a for a in args if a != '--dry']
    missing = {}
    files = [os.path.normpath(a) for a in args]
    fresh = [f for f in files if not os.path.exists(os.path.join(TG, mapped(f)))]
    if not dry:
        for f in fresh:
            out = os.path.join(TG, mapped(f))
            os.makedirs(os.path.dirname(out), exist_ok=True)
            open(out, 'w').write('')
    for f in files:
        src = open(os.path.join(BOTMUX, f)).read()
        new = rewrite(f, src, missing)
        if not dry and f in fresh:
            open(os.path.join(TG, mapped(f)), 'w').write(f'// Ported from botmux (MIT), src/{f}. See THIRD_PARTY_NOTICES.md.\n' + new)
    for k in sorted(missing):
        print('MISSING', k, '<-', ', '.join(sorted(missing[k])))

main()
