import concurrent.futures, subprocess, json, re, pathlib, gzip, hashlib, datetime, time
root=pathlib.Path(__file__).resolve().parent.parent
out=root/'docs/composio-audit';out.mkdir(exist_ok=True)
apps=re.findall(r"\['([a-z0-9_]+)', '([^']+)', '([^']+)', '(P[012])'\]", (root/'src/genius/integrations.ts').read_text().split('].map')[0])
print('source apps',len(apps),flush=True)
def collect(a):
 slug,name,category,priority=a
 url='https://docs.composio.dev/toolkits/'+slug
 dest=out/(slug+'.json.gz')
 if dest.exists():
  try:
   d=json.loads(gzip.decompress(dest.read_bytes()))
   if d.get('toolkit',{}).get('slug')==slug:
    prov=d['provenance'];prov['schemaCount']=sum(isinstance(z.get('input_parameters'),dict) for z in d['tools']);prov['undefinedInputCount']=sum(z.get('input_parameters')=='$undefined' for z in d['tools']);d['provenance']=prov;dest.write_bytes(gzip.compress(json.dumps(d,ensure_ascii=False,separators=(',',':')).encode(),mtime=0));return prov
  except:pass
 error='unknown'
 for attempt in range(3):
  try:
   p=subprocess.run(['curl','-fLsS','--max-time','65','--retry','1','--retry-delay','1',url],capture_output=True,timeout=140)
   if p.returncode:raise RuntimeError(p.stderr.decode(errors='replace')[:500])
   page=p.stdout.decode('utf-8')
   for m in re.finditer(r'self\.__next_f\.push\((.*?)\)</script>',page):
    try:
     x=json.loads(m.group(1));t=x[1]
     if not isinstance(t,str) or '"toolkit":{"slug"' not in t:continue
     o=json.JSONDecoder().raw_decode(t[t.index('['):])[0][3]
     tk=o['toolkit'];tools=o['tools']
     if tk['slug']!=slug:raise ValueError('redirect/slug mismatch: '+tk['slug'])
     if not isinstance(tools,list) or any(not isinstance(z,dict) or not z.get('slug') for z in tools):raise ValueError('invalid tool descriptors')
     ids=[z['slug'] for z in tools]
     if len(ids)!=len(set(ids)):raise ValueError('duplicate IDs')
     declared=tk.get('toolCount')
     actual=len(tools);deprecated=sum(z.get('is_deprecated') is True for z in tools)
     status='complete' if declared==actual else 'count_mismatch'
     prov={'slug':slug,'name':name,'category':category,'priority':priority,'source':url,'retrievedAt':datetime.datetime.now(datetime.timezone.utc).isoformat(),'status':status,'declaredCount':declared,'actualCount':actual,'deprecatedCount':deprecated,'currentCount':actual-deprecated,'schemaCount':sum(isinstance(z.get('input_parameters'),dict) for z in tools),'undefinedInputCount':sum(z.get('input_parameters')=='$undefined' for z in tools),'sourceSha256':hashlib.sha256(p.stdout).hexdigest(),'toolIds':ids}
     tk={k:v for k,v in tk.items() if k not in ['tools','triggers']}
     raw=json.dumps({'provenance':prov,'toolkit':tk,'tools':tools},ensure_ascii=False,separators=(',',':')).encode()
     dest.write_bytes(gzip.compress(raw,mtime=0));print(slug,status,actual,flush=True);return prov
    except (json.JSONDecodeError,KeyError,TypeError,IndexError):continue
   raise RuntimeError('missing exact toolkit tool inventory')
  except Exception as e:error=str(e);time.sleep(1+attempt)
 print(slug,'FAILED',error,flush=True)
 return {'slug':slug,'name':name,'category':category,'priority':priority,'source':url,'status':'unavailable','error':error}
with concurrent.futures.ThreadPoolExecutor(max_workers=10) as pool:
 results=list(pool.map(collect,apps))
summary={'catalogCount':len(apps),'covered':sum(r['status']=='complete' for r in results),'partial':sum(r['status']=='count_mismatch' for r in results),'unavailable':sum(r['status']=='unavailable' for r in results),'documentedTools':sum(r.get('actualCount',0) for r in results),'nondeprecatedTools':sum(r.get('currentCount',0) for r in results),'schemaCount':sum(r.get('schemaCount',0) for r in results),'undefinedInputCount':sum(r.get('undefinedInputCount',0) for r in results),'providers':results}
(out/'manifest.json').write_text(json.dumps(summary,indent=2,ensure_ascii=False))
print('FINAL',json.dumps({k:v for k,v in summary.items() if k!='providers'}),flush=True)
