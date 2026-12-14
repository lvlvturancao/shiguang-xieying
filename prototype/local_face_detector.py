import json, sys
from pathlib import Path
import cv2

p = Path(sys.argv[1])
img = cv2.imread(str(p))
if img is None:
    print(json.dumps({'state':'unreadable','faces':[]}, ensure_ascii=False)); raise SystemExit
gray = cv2.cvtColor(img, cv2.COLOR_BGR2GRAY)
cascade = cv2.CascadeClassifier(str(Path(cv2.data.haarcascades) / 'haarcascade_frontalface_default.xml'))
faces = cascade.detectMultiScale(gray, scaleFactor=1.1, minNeighbors=5, minSize=(32,32))
print(json.dumps({'state':'ok','faces':[{'x':int(x),'y':int(y),'width':int(w),'height':int(h)} for x,y,w,h in faces]}, ensure_ascii=False))
