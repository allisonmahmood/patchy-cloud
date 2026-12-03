#!/usr/bin/env python3
"""THROWAWAY invented live-cloud recovery exercise. Stop continuous learning first.
Creates, revises and forgets only its own invented lunar-garden lesson.
"""
import sys, json, uuid, time
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parent))
import learn as l
import fcntl
lock = (l.STATE / 'lock').open('w')
fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
r=l.RPC()
try:
    epoch=r.cloud('status')['epoch']
    sid=l.digest('invented-1685:'+uuid.uuid4().hex)
    def event(text):
        return {'sourceId':sid,'revision':l.digest(text),'reference':'invented://1685/'+sid,'project':'INVENTED lunar garden','user':text,'nearbyAssistantContext_not_user_evidence':''}
    a=l.analyze([event('INVENTED explicit guidance: use amber labels only for the lunar garden demo.')],[])[0]
    r.cloud('remember',{**a,'epoch':epoch},uuid.uuid4().hex)
    current=[x for x in l.briefing(r) if x['id']==a['id']]
    b=l.analyze([event('INVENTED correction: replace the earlier amber label guidance with teal labels, only in the lunar garden demo. This supersedes amber.')],current)[0]
    assert b['id']==a['id'] and b['base']==1
    state=json.loads((l.STATE/'state.json').read_text())
    pending={'epoch':epoch,'writes':[b],'keys':[uuid.uuid4().hex],'acknowledged':[],'events':[]}
    path=l.STATE/'pending.json'
    l.write(path,pending)
    class Fail:
        def cloud(self,tool,*args):
            if tool=='remember': raise RuntimeError('INVENTED network failure')
            return r.cloud(tool,*args)
    try:l.deliver(Fail(),state,pending,path)
    except RuntimeError:pass
    assert path.exists() and not pending['acknowledged']
    l.deliver(r,state,json.loads(path.read_text()),path)
    found=r.cloud('inspect',{'id':a['id']})['lesson']
    assert found['currentRevision']==2
    print('PASS same lesson revised after contrary evidence; failed cloud write retained and replayed once',flush=True)
    # A separately prepared batch is invalidated by forgetting, then the same source remains suppressed.
    pending={'epoch':epoch,'writes':[{**b,'base':2}],'keys':[uuid.uuid4().hex],'acknowledged':[],'events':[]}
    l.write(path,pending)
    r.cloud('forget',{'id':a['id'],'epoch':epoch},uuid.uuid4().hex)
    try:l.deliver(r,state,pending,path)
    except RuntimeError:pass
    else:raise AssertionError('stale prepared write accepted')
    assert not path.exists()
    epoch=r.cloud('status')['epoch']
    try:r.cloud('remember',{**a,'id':l.digest(uuid.uuid4().hex),'epoch':epoch},uuid.uuid4().hex)
    except l.Refused as e:assert str(e)=='suppressed'
    else:raise AssertionError('forgotten source replayed')
    print('PASS forget invalidated prepared batch and suppressed backlog source under fresh id',flush=True)
finally:r.close()
