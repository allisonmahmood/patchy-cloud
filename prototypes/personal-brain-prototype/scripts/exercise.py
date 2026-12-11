"""Direct invented-data exercise, not a test framework. Requires pnpm patchy dev."""
import hashlib, json, subprocess, uuid, tempfile
from pathlib import Path

def key(s): return hashlib.sha256(s.encode()).hexdigest()
def call(tool, args={}, peer=False, expect=None):
    p=subprocess.run(['pnpm','patchy','dev','agent',tool,json.dumps(args),'--json']+(['--colleague'] if peer else []),capture_output=True,text=True)
    r=json.loads(p.stdout or p.stderr)
    if expect: assert r.get('code')==expect,r
    else: assert 'result' in r,r
    print(json.dumps({'tool':tool,'peer':peer,'result':r}))
    return r.get('result',r)

run=uuid.uuid4().hex
original=Path(tempfile.mkdtemp(prefix='personal-brain-prototype-source-'))/'invented-conversation.txt'
original.write_text('INVENTED original source: lunar gardening label experiment.')
original_hash=key(original.read_text())
lesson,child,source=map(key,[run+'lesson',run+'child',run+'authored-event'])
s=call('status'); epoch=s['epoch']
draft=dict(id=lesson,epoch=epoch,base=0,body='INVENTED: use violet labels in the lunar gardening demo.',scope='Invented lunar gardening project only',status='inferred',evidence=[dict(sourceId=source,reference=original.as_uri(),observation='Invented observation, no real personal evidence.')],derivedFrom=[])
call('remember',draft)
call('recall',dict(search='lunar',offset=0));call('inspect',dict(id=lesson))
corrected={**draft,'base':1,'status':'stated','body':'INVENTED CORRECTION: use amber labels only in the lunar gardening demo.'}
call('remember',corrected);call('inspect',dict(id=lesson))
call('remember',{**draft,'id':child,'body':'INVENTED derived amber guidance','derivedFrom':[lesson],'evidence':[{**draft['evidence'][0],'sourceId':key(run+'child-event')}]})
for tool,args in [('status',{}),('recall',dict(search='lunar',offset=0)),('inspect',dict(id=lesson)),('remember',corrected),('forget',dict(id=lesson,epoch=epoch))]:call(tool,args,True,'private_memory')
call('forget',dict(id=lesson,epoch=epoch))
call('inspect',dict(id=lesson),expect='not_found');call('inspect',dict(id=child),expect='not_found')
call('recall',dict(search='lunar',offset=0))
call('remember',corrected,expect='stale_write')
s=call('status')
call('remember',{**draft,'epoch':s['epoch'],'id':key(run+'renamed')},expect='suppressed')
assert call('recall',dict(search='lunar',offset=0))['total']==0
assert key(original.read_text())==original_hash
print('Original invented source unchanged:', str(original))
print('PASS: correction, private tool boundary, transitive forget, source suppression and stale prepared write.')
