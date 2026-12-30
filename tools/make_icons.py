# Renders the PNG app icons (PIL), matching icon.svg. Run from tools/: python3 make_icons.py (needs Pillow)
from PIL import Image, ImageDraw
def render(size, maskable=False, out=""):
    S=4; W=512*S
    im=Image.new("RGBA",(W,W),(0,0,0,0)); d=ImageDraw.Draw(im)
    bg=(11,13,16,255); acc=(45,212,191,255); ring=(29,42,44,255); ink=(4,34,30,255)
    if maskable: d.rectangle([0,0,W,W],fill=bg); sc=0.8
    else: d.rounded_rectangle([0,0,W-1,W-1],radius=112*S,fill=bg); sc=1.0
    c=256*S; r=150*S*sc; w=int(28*S*sc)
    def p(x): return c+(x-256)*S*sc
    d.ellipse([c-r,c-r,c+r,c+r],outline=ring,width=w)
    d.arc([c-r,c-r,c+r,c+r],start=-90,end=0,fill=acc,width=w)
    for ang in (-90,0):
        import math; a=math.radians(ang); x=c+(r-w/2)*math.cos(a); y=c+(r-w/2)*math.sin(a)
        d.ellipse([x-w/2,y-w/2,x+w/2,y+w/2],fill=acc)
    d.rounded_rectangle([p(176),p(196),p(336),p(308)],radius=34*S*sc,fill=acc)
    d.polygon([(p(206),p(300)),(p(192),p(340)),(p(242),p(308))],fill=acc)
    for x in (218,256,294):
        rr=11*S*sc; d.ellipse([p(x)-rr,p(252)-rr,p(x)+rr,p(252)+rr],fill=ink)
    im.resize((size,size),Image.LANCZOS).save(out)
render(512,out="../web/icon-512.png"); render(192,out="../web/icon-192.png"); render(512,True,"../web/icon-maskable-512.png")
