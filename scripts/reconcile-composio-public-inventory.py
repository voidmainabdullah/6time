import json,gzip,re,pathlib,subprocess,datetime,hashlib
root=pathlib.Path(__file__).resolve().parent.parent/'docs/composio-audit'
for f in root.glob('*.json.gz'):
 d=json.load(gzip.open(f));p=d['provenance']
 if p['status']!='count_mismatch' or p.get('reconciliation'):continue
 raw=subprocess.check_output(['curl','-fLsS','--max-time','90',p['source']])
 for m in re.finditer(r'self\.__next_f\.push\((.*?)\)</script>',raw.decode()):
  try:
   t=json.loads(m.group(1))[1]
   if not isinstance(t,str) or '"toolkit":{"slug"' not in t:continue
   o=json.JSONDecoder().raw_decode(t[t.index('['):])[0][3]
   if o['toolkit']['slug']!=p['slug']:continue
   compact=[x['slug'] for x in o['toolkit']['tools']]
   expanded=[x['slug'] for x in o['tools']]
   evidence={'source':p['source'],'retrievedAt':datetime.datetime.now(datetime.timezone.utc).isoformat(),'sourceSha256':hashlib.sha256(raw).hexdigest(),'declaredCount':o['toolkit']['toolCount'],'compactCount':len(compact),'expandedCount':len(expanded),'compactOnly':sorted(set(compact)-set(expanded)),'expandedOnly':sorted(set(expanded)-set(compact)),'compactToolIds':compact}
   print(p['slug'],len(compact),len(expanded),len(evidence['expandedOnly']),flush=True)
   p['reconciliation']=evidence;d['provenance']=p;f.write_bytes(gzip.compress(json.dumps(d,ensure_ascii=False,separators=(',',':')).encode(),mtime=0))
   break
  except (KeyError,ValueError,TypeError,IndexError):continue
