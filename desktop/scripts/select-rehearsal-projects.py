import json
import shutil
import sqlite3
import subprocess
import sys
from pathlib import Path
# Operates only on a staged full backup. The bundled JS exporter lives in reconciliation/.
base = Path(sys.argv[1])
r=base/'reconciliation'
src=base/'Botling 3/server/server.db'
registry=json.loads((r/'registry-capture.json').read_text())
snapshot=r/'v3-migration-snapshot.db'
shutil.copy2(src,snapshot)
profiles={p['id']:p for p in registry}
with sqlite3.connect(snapshot) as db:
    assert not db.execute("SELECT 1 FROM meta WHERE key='conversationsOnly'").fetchone()
    db.execute("INSERT INTO meta(key,value) VALUES ('backupAt',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
               (json.loads((r/'server-db-capture.json').read_text())['start'],))
    ids=dict(db.execute("SELECT key,value FROM meta WHERE key IN ('ids.main','ids.maintainer')"))
    assert len(ids)==2 and len(set(ids.values()))==2
    selected = {ident: 'project' for ident in profiles}
    for ident, profile in profiles.items():
        parent = profile.get('parent')
        if parent and (parent not in profiles or profiles[parent].get('parent')):
            raise ValueError(f'Expected a top-level parent for {ident}')
    selected.update({i:key.removeprefix('ids.') for key,i in ids.items()})
    known={i for i, in db.execute('SELECT botId FROM bots')}
    counts={i:(n,size) for i,n,size in db.execute('SELECT botId,count(*),sum(length(cast(body as blob))) FROM messages GROUP BY botId')}
    for i,role in selected.items():
        if i not in known:
            name=profiles.get(i,{}).get('name') or {'main':'Main bot','maintainer':'Maintainer'}[role]
            db.execute("insert into bots(botId,settings) values (?,?)",(i,json.dumps({'name':name})))
index={i:dict(registry=i in profiles,bots=i in known,messages=i in counts,role=role) for i,role in selected.items()}
(r/'work/source-projects.json').write_text(json.dumps(index,indent=2))
print('Selected', len(selected), 'sub bots', sum(bool(p.get('parent')) for p in profiles.values()),
      'workflows', sum(bool(p.get('workflow')) for p in profiles.values()),
      'messages', sum(counts.get(i, (0, 0))[0] for i in selected), flush=True)
groups=[]
for i in sorted(selected,key=lambda i:-counts.get(i,(0,0))[1]):
    size=counts.get(i,(0,0))[1]
    if not groups or groups[-1][0]+size>30_000_000:
        groups.append([0,[]])
    groups[-1][0]+=size
    groups[-1][1].append(i)
for n,(_,group) in enumerate(groups):
    subprocess.run(['node',r/'export-core-v5-rehearsal.cjs',snapshot,r/'work'/f'export-{n:02}.json',*group],check=True)
    print('Exported group',n,'projects',len(group),flush=True)
