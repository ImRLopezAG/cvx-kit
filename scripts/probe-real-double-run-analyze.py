"""Attribution for scripts/probe-real-double-run.mjs evidence.

usage: python3 -I scripts/probe-real-double-run-analyze.py <evidence-dir> [--detail]
For every write: handler runs that completed (function log, with arguments), committed
effects (rows), ledger refusals, and every Mutation frame that carried it.
"""
import json, sys, re, collections

out = sys.argv[1]
detail = '--detail' in sys.argv
runs = [json.loads(l) for l in open(f'{out}/runs.jsonl')]
completions = []
occ = []
for line in open(f'{out}/function-log.jsonl'):
    try:
        e = json.loads(line)
    except Exception:
        continue
    if e.get('kind') == 'Completion' and e.get('udfType') == 'Mutation' and (e.get('occInfo') or e.get('willRetry')):
        occ.append(e)
    if e.get('kind') == 'Completion' and e.get('udfType') == 'Mutation' and str(e.get('identifier', '')).startswith('probe:'):
        completions.append(e)

# writeId -> completed handler runs (log line from inside the handler)
handler = collections.defaultdict(list)
refusals = []  # (clientId, seq, entry)
other_fail = []
for e in completions:
    ids = []
    for ll in e.get('logLines') or []:
        for m in ll.get('messages', []):
            mm = re.search(r'probe-run (\{.*\})', m.replace('\\"', '"'))
            if mm:
                ids.append(json.loads(mm.group(1)))
    err = e.get('error')
    if err and 'already-applied' in err:
        cm = re.search(r'"clientId":\s*"([^"]+)"', err)
        sm = re.search(r'"seq":\s*(\d+)', err)
        refusals.append((cm and cm.group(1), sm and int(sm.group(1)), e))
    elif err:
        other_fail.append(e)
    for a in ids:
        handler[a['writeId']].append({'fn': a['fn'], 'ok': not err, 'requestId': e.get('requestId'), 'ts': e.get('timestamp'), 'occ': e.get('occInfo'), 'retry': e.get('willRetry')})

rows = collections.OrderedDict()
attrib = []
for r in runs:
    key = (r['name'], r['ledger'])
    row = rows.setdefault(key, {'runs': 0, 'writes': 0, 'handler_runs': 0, 'effects': 0, 'refused': 0, 'logged': 0, 'occ': 0, 'extra_effect_runs': 0, 'extra_handler_runs': 0, 'resent': 0, 'rejected': 0, 'missing': 0, 'other_fail': 0})
    row['runs'] += 1
    writes = [w for t in r['tabs'] for w in t['writes']]
    row['writes'] += len(writes)
    eff = collections.Counter(x['writeId'] for x in r['effects'])
    row['effects'] += sum(eff.values())
    # Mutation frames per write, across tabs
    sends = collections.defaultdict(list)
    sync_of = {}
    for t in r['tabs']:
        connect = {}
        for f in t['frames']:
            if f.get('type') == 'Connect' and f['dir'] == 'out':
                connect[f['connection']] = f
            if f.get('type') == 'Mutation' and f['dir'] == 'out':
                c = connect.get(f['connection'], {})
                sends[f['writeId']].append({'tab': t['tab'], 'conn': f['connection'], 'requestId': f['requestId'], 'state': f['state'], 'at': f['at'], 'session': t['sessionId'][:8], 'connectionCount': c.get('connectionCount'), 'maxTs': c.get('maxObservedTimestamp'), 'sync': f.get('sync')})
                if f.get('sync'):
                    sync_of[(f['sync']['clientId'], f['sync']['seq'])] = f['writeId']
    ref = collections.Counter()
    for cid, seq, e in refusals:
        w = sync_of.get((cid, seq))
        if w:
            ref[w] += 1
    for w in writes:
        wid = w['writeId']
        logged = [x for x in handler.get(wid, []) if x['ok']]
        h = [x for x in logged if not x['retry']]
        row['logged'] += len(logged)
        row['occ'] += len(logged) - len(h)
        row['handler_runs'] += len(h)
        row['refused'] += ref[wid]
        if len(sends[wid]) > 1:
            row['resent'] += 1
        if w.get('outcome') != 'resolved':
            row['rejected'] += 1
        if eff[wid] == 0:
            row['missing'] += 1
        if eff[wid] > 1:
            row['extra_effect_runs'] += eff[wid] - 1
        if len(logged) > 1 or eff[wid] > 1 or ref[wid]:
            row['extra_handler_runs'] += max(0, len(h) - 1)
            attrib.append({'case': key, 'run': r['run'], 'write': wid, 'kind': w['kind'], 'outcome': w.get('outcome'), 'code': w.get('code'), 'effects': eff[wid], 'handler_runs': logged, 'refused': ref[wid], 'sends': sends[wid], 'restarts': [(t['tab'], x['at'], x['call']) for t in r['tabs'] for x in t['restarts']]})

print('| Case | Ledger | Restarts | Writes | "Function executed" (error-free Completion) | of which OCC-aborted (willRetry) | Committed runs | Effects | Extra effects | Ledger refusals | Writes re-sent | Rejected | Missing |')
print('| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |')
for (name, ledger), v in rows.items():
    print(f"| {name} | {'on' if ledger else 'off'} | {v['runs']} | {v['writes']} | {v['logged']} | {v['occ']} | {v['handler_runs']} | {v['effects']} | {v['extra_effect_runs']} | {v['refused']} | {v['resent']} | {v['rejected']} | {v['missing']} |")
print(f'\nfunction-log Completion entries with occInfo or willRetry: {len(occ)}')
for e in occ[:3]:
    print('  ', json.dumps({k: e.get(k) for k in ('identifier', 'error', 'occInfo', 'willRetry', 'requestId', 'executionId')})[:400])
print(f'\nother failed mutation completions: {len(other_fail)}')
for e in other_fail[:5]:
    print('  ', e.get('identifier'), str(e.get('error'))[:200])
print(f'\nwrites with more than one run, an extra effect or a ledger refusal: {len(attrib)}')
for a in attrib if detail else attrib[:40]:
    print(json.dumps(a))
