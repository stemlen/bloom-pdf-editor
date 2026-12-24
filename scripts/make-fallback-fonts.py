"""Builds public/fonts: small subsets of open fonts used when a PDF's own font lacks a typed letter.

  python3 scripts/make-fallback-fonts.py <dir with the source TTFs>

Sources (SIL OFL 1.1): Liberation Sans/Serif/Mono 2.x, Carlito, Caladea, Noto Sans Devanagari (variable).
The families are renamed because the OFL reserves the original names for unmodified fonts.
"""
import glob, os, sys
from fontTools.subset import Options, Subsetter
from fontTools.ttLib import TTFont
from fontTools.varLib.instancer import instantiateVariableFont

LATIN = [*range(0x20, 0x7F), *range(0xA0, 0x180), 0x192, *range(0x218, 0x21C), *range(0x2C6, 0x2DE),
         *range(0x370, 0x400), *range(0x400, 0x460), *range(0x490, 0x494), *range(0x1E80, 0x1E86), 0x1E9E,
         *range(0x2010, 0x2028), *range(0x2030, 0x203B), 0x2044, *range(0x20A0, 0x20C0), 0x2116, 0x2122,
         *range(0x2190, 0x2196), 0x2202, 0x2206, 0x220F, 0x2211, 0x2212, 0x221A, 0x221E, 0x222B, 0x2248,
         0x2260, 0x2264, 0x2265, 0x25A0, 0x25AA, 0x25CB, 0x25CF, 0x2713]
DEVA = [*range(0x20, 0x7F), 0xA0, 0xA9, 0xB7, 0x2013, 0x2014, 0x2018, 0x2019, 0x201C, 0x201D, 0x2022, 0x2026,
        0x200C, 0x200D, 0x20B9, 0x25CC, *range(0x900, 0x980), *range(0x1CD0, 0x1CFB), *range(0xA8E0, 0xA900)]
FACES = {'': 'Regular', '-bold': 'Bold', '-italic': 'Italic', '-bolditalic': 'BoldItalic'}
SETS = {'sans': ('LiberationSans', 'Bloom Sans'), 'serif': ('LiberationSerif', 'Bloom Serif'),
        'mono': ('LiberationMono', 'Bloom Mono'), 'carlito': ('Carlito', 'Bloom Carl'), 'caladea': ('Caladea', 'Bloom Cala')}
OUT = os.path.join(os.path.dirname(__file__), '..', 'public', 'fonts')


def save(font, chars, family, face, name, layout):
    o = Options()
    o.hinting = False
    o.layout_features = ['*'] if layout else []
    o.notdef_outline = True
    o.name_IDs = [0, 1, 2, 4, 6, 13, 14]
    o.drop_tables += ['DSIG', 'FFTM', 'kern'] + ([] if layout else ['GSUB', 'GPOS', 'GDEF'])
    s = Subsetter(o)
    s.populate(unicodes=chars)
    s.subset(font)
    ps = f"{family.replace(' ', '')}-{face}"
    for rec in font['name'].names:
        value = {1: family, 2: face, 4: f'{family} {face}', 6: ps}.get(rec.nameID)
        if value:
            rec.string = value
    path = os.path.join(OUT, f'{name}.ttf')
    font.save(path)
    print(path, os.path.getsize(path))


src = sys.argv[1]
find = lambda n: next(iter(glob.glob(os.path.join(src, '**', n), recursive=True)))
for key, (stem, family) in SETS.items():
    for suffix, face in FACES.items():
        save(TTFont(find(f'{stem}-{face}.ttf')), LATIN, family, face, key + suffix, False)
for suffix, face, weight in (('', 'Regular', 400), ('-bold', 'Bold', 700)):
    var = TTFont(find('*NotoSansDevanagari*.ttf'))
    save(instantiateVariableFont(var, {'wght': weight, 'wdth': 100}), DEVA, 'Bloom Devanagari', face, 'devanagari' + suffix, True)
