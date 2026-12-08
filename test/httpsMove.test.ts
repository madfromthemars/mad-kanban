// Automatic move from the old plain http address to its https twin (src/team/relocation.ts).
import {
  HTTPS_MOVES,
  checkHttpsMove,
  httpsMoveTarget,
  isDowngrade,
  relocationTarget,
  storageUrlFor,
} from '../src/team/relocation';

let fails = 0;
const ok = (c: any, m: string) => {
  console.log((c ? 'ok   ' : 'FAIL ') + m);
  if (!c) fails++;
};

const OLD = 'http://170.168.60.196:8787';
const NEW = 'https://kanban.warehause-ac.uz';

type Reply = { status: number; json: any } | Error;
function fakeServer(health: Reply, me: Reply) {
  const calls: string[] = [];
  const get = async (url: string, token?: string) => {
    calls.push(`${url.replace(/\?.*$/, '')}${token ? ' (key)' : ''}`);
    const r = url.includes('/api/health') ? health : me;
    if (r instanceof Error) throw r;
    return r;
  };
  return { get, calls };
}

(async () => {
  // Which addresses move.
  ok(httpsMoveTarget(OLD) === NEW, 'old address maps to https');
  ok(httpsMoveTarget(`${OLD}/`) === NEW, 'trailing slash too');
  ok(httpsMoveTarget(`${OLD}//`) === NEW, 'several trailing slashes too');
  ok(httpsMoveTarget(NEW) === null, 'https address stays');
  ok(httpsMoveTarget('http://170.168.60.196:8788') === null, 'other port: no move');
  ok(httpsMoveTarget('http://10.0.0.5:8787') === null, 'other servers: no move');
  ok(httpsMoveTarget(null) === null && httpsMoveTarget('') === null, 'no address: no move');
  ok(
    Object.values(HTTPS_MOVES).every((u) => u.startsWith('https://')),
    'every target is https'
  );

  // Health ok + key accepted as the same person -> switch.
  let s = fakeServer(
    { status: 200, json: { ok: true, ts: 1, movedTo: null } },
    { status: 200, json: { user: { id: 'u1' } } }
  );
  let r = await checkHttpsMove(NEW, 'key', 'u1', s.get);
  ok(r.ok, 'health ok + key ok -> switches');
  ok(
    s.calls.join(',') === `${NEW}/api/health,${NEW}/api/me (key)`,
    'checked health first, then the key'
  );

  // Health fails -> stays (and doesn't send the key anywhere).
  s = fakeServer({ status: 502, json: null }, { status: 200, json: { user: { id: 'u1' } } });
  r = await checkHttpsMove(NEW, 'key', 'u1', s.get);
  ok(!r.ok && /health 502/.test(r.reason || ''), 'health 502 -> stays');
  ok(!s.calls.some((c) => c.includes('(key)')), 'key not sent when health fails');

  s = fakeServer(new Error('net::ERR_NAME_NOT_RESOLVED'), { status: 200, json: {} });
  r = await checkHttpsMove(NEW, 'key', 'u1', s.get);
  ok(!r.ok && /ERR_NAME/.test(r.reason || ''), 'network error -> stays');

  s = fakeServer(
    { status: 200, json: { ok: false } },
    { status: 200, json: { user: { id: 'u1' } } }
  );
  ok(!(await checkHttpsMove(NEW, 'key', 'u1', s.get)).ok, 'health without ok:true -> stays');

  s = fakeServer(
    { status: 200, json: { ok: true, movedTo: 'https://elsewhere' } },
    { status: 200, json: { user: { id: 'u1' } } }
  );
  ok(!(await checkHttpsMove(NEW, 'key', 'u1', s.get)).ok, 'new address announcing a move -> stays');

  // Key refused, or someone else's account -> stays.
  s = fakeServer({ status: 200, json: { ok: true } }, { status: 401, json: { error: 'invalid' } });
  r = await checkHttpsMove(NEW, 'key', 'u1', s.get);
  ok(!r.ok && /401/.test(r.reason || ''), 'key refused -> stays');
  s = fakeServer(
    { status: 200, json: { ok: true } },
    { status: 200, json: { user: { id: 'other' } } }
  );
  ok(!(await checkHttpsMove(NEW, 'key', 'u1', s.get)).ok, 'different person -> stays');
  s = fakeServer({ status: 200, json: { ok: true } }, new Error('timeout'));
  ok(!(await checkHttpsMove(NEW, 'key', 'u1', s.get)).ok, '/api/me network error -> stays');

  // Local stores keep their old name after the move; other servers unaffected.
  const alias = { url: NEW, storageUrl: OLD };
  ok(storageUrlFor(NEW, alias) === OLD, 'after the move, stores keep the old name');
  ok(storageUrlFor(`${NEW}/`, alias) === OLD, 'trailing slash on the new address too');
  ok(storageUrlFor(OLD, alias) === OLD, 'still on old: old name');
  ok(
    storageUrlFor('https://other.example', alias) === 'https://other.example',
    'other server: own name'
  );
  ok(storageUrlFor(NEW, null) === NEW, 'joined over https from the start: https name');

  // Never move https -> plain (a faked movedTo on the plain address can't pull people back).
  ok(isDowngrade(NEW, OLD), 'https -> http is a downgrade');
  ok(!isDowngrade(OLD, NEW), 'http -> https is fine');
  ok(
    relocationTarget({ movedTo: OLD }) === OLD &&
      isDowngrade(NEW, relocationTarget({ movedTo: OLD })!),
    'movedTo to the plain address is caught by the downgrade check'
  );

  if (fails) {
    console.error(`${fails} https move tests failed`);
    process.exit(1);
  }
  console.log('https move tests passed');
})();
