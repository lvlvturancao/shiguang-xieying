#!/usr/bin/env python
# -*- coding: utf-8 -*-
import os, urllib.request
from pathlib import Path
out = str(Path(__file__).resolve().parent / 'assets')
os.makedirs(out, exist_ok=True)
urls = {
  'media1.jpg': 'https://aka.doubaocdn.com/s/EEhSNlFh8o',
  'media2.jpg': 'https://aka.doubaocdn.com/s/1azkPWIsds',
  'media3.jpg': 'https://aka.doubaocdn.com/s/031foVAnWO',
  'media4.jpg': 'https://aka.doubaocdn.com/s/YgjcWrEiV8',
  'media5.jpg': 'https://aka.doubaocdn.com/s/cERkCVcbVY',
  'media6.jpg': 'https://aka.doubaocdn.com/s/NWJHKDzb2n',
  'person1.jpg': 'https://aka.doubaocdn.com/s/KldOcG3pR2',
  'person2.jpg': 'https://aka.doubaocdn.com/s/NzfzsDL29D',
  'person3.jpg': 'https://aka.doubaocdn.com/s/aC4q2jEsO7',
  'person4.jpg': 'https://aka.doubaocdn.com/s/oq4UO2gkTK',
  'person5.jpg': 'https://aka.doubaocdn.com/s/a3MWGuTVCg',
  'person6.jpg': 'https://aka.doubaocdn.com/s/hIYBAjDCP9',
}
for name, url in urls.items():
    p = os.path.join(out, name)
    try:
        req = urllib.request.Request(url, headers={'User-Agent': 'Mozilla/5.0'})
        with urllib.request.urlopen(req, timeout=30) as r, open(p, 'wb') as f:
            f.write(r.read())
        print(name, 'OK', os.path.getsize(p))
    except Exception as e:
        print(name, 'FAIL', e)
