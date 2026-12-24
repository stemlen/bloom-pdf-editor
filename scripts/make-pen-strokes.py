"""Turns a single-line SVG font (from the hersheytext package) into the pen strokes in src/engine/pen.

make-pen-strokes.py FONT.svg OUT.json NAME LICENCE
"""
import re,json,sys,xml.etree.ElementTree as ET
src,dst,name,lic=sys.argv[1:]
t=ET.parse(src);f=[e for e in t.iter() if e.tag.endswith('font')][0];dw=float(f.get('horiz-adv-x'))
def strokes(d):
  out=[];cur=None;p=(0,0)
  for c,a in re.findall(r'([A-Za-z])([^A-Za-z]*)',d):
    n=[float(v) for v in re.findall(r'-?\d*\.?\d+(?:e-?\d+)?',a)]
    if c=='M': 
      cur=[(n[0],n[1])];out.append(cur);p=cur[0]
      for i in range(2,len(n),2): cur.append((n[i],n[i+1]));p=cur[-1]
    elif c=='L':
      for i in range(0,len(n),2): p=(n[i],n[i+1]);cur.append(p)
    elif c=='C':
      for i in range(0,len(n),6):
        q=n[i:i+6]
        for k in range(1,9):
          u=k/8;v=1-u
          cur.append(tuple(v**3*p[j]+3*v*v*u*q[j]+3*v*u*u*q[2+j]+u**3*q[4+j] for j in (0,1)))
        p=(q[4],q[5])
    else: raise SystemExit('command '+c)
  return [[round(v) for pt in s for v in pt] for s in out]
g={}
for e in f:
  if e.tag.endswith('glyph') and len(e.get('unicode') or '')==1:
    g[e.get('unicode')]=[round(float(e.get('horiz-adv-x') or dw)),strokes(e.get('d') or '')]
json.dump({'name':name,'license':lic,'unitsPerEm':1000,'glyphs':g},open(dst,'w'),ensure_ascii=False,separators=(',',':'))
print(len(g),{len(s) for v in g.values() for s in v[1] if len(s)<4})
