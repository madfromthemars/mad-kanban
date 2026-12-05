// Dead-socket detection in TeamClient: a socket that looks open but gets no
// answers (after sleep, a Wi-Fi change, the phone app backgrounded) must be
// dropped and reconnected quickly, not left until the OS gives up on it.
export {};

let fails = 0;
const ok = (c: any, m: string) => { console.log((c ? 'ok   ' : 'FAIL ') + m); if (!c) fails++; };

// ---- fake clock + timers (installed before TeamClient is used) ----
let now = 1_000_000;
type T = { id: number; at: number; fn: () => void; every?: number };
let timers: T[] = [];
let nextId = 1;
const fakeWin: any = {
  setTimeout: (fn: () => void, ms: number) => { const id = nextId++; timers.push({ id, at: now + ms, fn }); return id; },
  clearTimeout: (id: number) => { timers = timers.filter((t) => t.id !== id); },
  setInterval: (fn: () => void, ms: number) => { const id = nextId++; timers.push({ id, at: now + ms, fn, every: ms }); return id; },
  clearInterval: (id: number) => { timers = timers.filter((t) => t.id !== id); },
};
/** Advance time, firing due timers in order. `frozen` = the machine sleeps: no timers run until the end. */
function advance(ms: number, frozen = false) {
  const end = now + ms;
  if (frozen) now = end;
  for (;;) {
    const due = timers.filter((t) => t.at <= end).sort((a, b) => a.at - b.at)[0];
    if (!due) break;
    now = Math.max(now, due.at);
    if (due.every) due.at = now + due.every;
    else timers = timers.filter((t) => t !== due);
    due.fn();
  }
  now = end;
}
Date.now = () => now;

const listeners: Record<string, Array<() => void>> = {};
const target = {
  addEventListener: (k: string, f: () => void) => { (listeners[k] ||= []).push(f); },
  removeEventListener: (k: string, f: () => void) => { listeners[k] = (listeners[k] || []).filter((x) => x !== f); },
};
const fire = (k: string) => (listeners[k] || []).forEach((f) => f());
(globalThis as any).activeWindow = fakeWin;
(globalThis as any).window = target;
(globalThis as any).document = { ...target, visibilityState: 'visible' };

// ---- fake WebSocket ----
class FakeWS {
  static CONNECTING = 0; static OPEN = 1; static CLOSING = 2; static CLOSED = 3;
  static all: FakeWS[] = [];
  readyState = 0;
  sent: string[] = [];
  binaryType = '';
  /** When false the server never answers (half-open socket). */
  answers = true;
  onopen: any; onmessage: any; onclose: any; onerror: any;
  constructor(public url: string) { FakeWS.all.push(this); }
  open() { this.readyState = 1; this.onopen?.(); }
  send(d: string) {
    this.sent.push(d);
    if (this.answers && d.includes('"ping"')) fakeWin.setTimeout(() => this.onmessage?.({ data: JSON.stringify({ type: 'pong' }) }), 50);
  }
  close() { this.readyState = 3; }
}
(globalThis as any).WebSocket = FakeWS;

const { TeamClient } = await import('../src/team/TeamClient');

const last = () => FakeWS.all[FakeWS.all.length - 1];
const c = new TeamClient('test');
const statuses: string[] = [];
c.emitter.on('status', (s: string) => statuses.push(s));
c.configure({ url: 'http://example.test', token: 't' });
last().open();
ok(c.status === 'connected', 'connects');

// 1. Healthy socket survives many pings.
advance(5 * 60_000);
ok(FakeWS.all.length === 1 && c.status === 'connected', 'healthy socket is kept for 5 min of pings');

// 2. Socket goes silent (half-open): replaced within ~35 s.
const dead = last();
dead.answers = false;
advance(36_000);
ok(FakeWS.all.length === 2, 'silent socket replaced within 36 s (ping every 25 s + 10 s wait)');
ok(dead.readyState === 3, 'dead socket closed');
last().open();
ok(c.status === 'connected', 'reconnected');

// 3. Computer sleeps for 10 min; socket died meanwhile. First tick after wake notices it fast.
const beforeSleep = last();
beforeSleep.answers = false;
const n = FakeWS.all.length;
advance(10 * 60_000, true); // frozen: timers catch up at once, like after wake
advance(6_000);
ok(FakeWS.all.length === n + 1, 'after sleep, dead socket replaced within ~6 s of waking');
last().open();

// 4. Window focus / app back to foreground on a dead socket: replaced within 5 s, no 25 s wait.
const bg = last();
bg.answers = false;
const m = FakeWS.all.length;
advance(1_000);
fire('focus');
advance(5_100);
ok(FakeWS.all.length === m + 1, 'focus on a dead socket reconnects within ~5 s');
last().open();

// 5. Focus on a healthy socket does not reconnect.
const healthy = last();
const k = FakeWS.all.length;
fire('focus');
(globalThis as any).document.visibilityState = 'visible';
fire('visibilitychange');
advance(6_000);
ok(FakeWS.all.length === k && healthy.readyState === 1, 'focus/visible on a healthy socket keeps it');

// 6. Offline: backoff grows; the "online" event reconnects at once.
healthy.readyState = 3;
healthy.onclose?.({ code: 1006 });
for (let i = 0; i < 5; i++) { advance(40_000); last().readyState = 3; last().onclose?.({ code: 1006 }); }
const j = FakeWS.all.length;
fire('online');
ok(FakeWS.all.length === j + 1, 'online event connects immediately (no backoff wait)');
last().open();
ok(c.status === 'connected', 'connected after network returns');

// 7. destroy removes listeners and timers.
c.destroy();
const d = FakeWS.all.length;
fire('online'); fire('focus');
advance(120_000);
ok(FakeWS.all.length === d, 'no reconnects after destroy');
ok((listeners.online || []).length === 0 && (listeners.focus || []).length === 0, 'listeners removed on destroy');

if (fails) { console.error(`${fails} team socket tests failed`); process.exit(1); }
console.log('team socket tests passed');
