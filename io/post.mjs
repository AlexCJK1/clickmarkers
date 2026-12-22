// One POST on a connection of its own, for a message that must not go out twice. When it fails, the error says
// whether anything can have been sent (`sent`). fetch cannot: a connection cut during the handshake and one cut
// after the message left both read "ECONNRESET". Here nothing is written until the connection is up, so a failure
// before that is safe to try again, and any failure after it is not. `onUp` is called at that moment.
import http from 'node:http';
import https from 'node:https';

export function post(url, { headers = {}, body = '', connectMs = 15000, answerMs = 60000, onUp } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const secure = u.protocol === 'https:';
    let sent = false;
    let over = false;
    let timer = null;
    const end = (err, answer) => {
      if (over) return;
      over = true;
      clearTimeout(timer);
      if (!err) return resolve(answer);
      req.destroy();
      reject(Object.assign(err, { sent }));
    };
    const limit = (ms, what) => {
      clearTimeout(timer);
      timer = setTimeout(
        () => end(Object.assign(new Error(`${what} after ${ms / 1000} s`), { code: 'ETIMEDOUT' })),
        ms,
      );
    };
    const up = () => {
      sent = true;
      onUp?.();
      limit(answerMs, 'no answer');
    };
    // agent: false gives a new connection each time; on one used before, nobody could say what had been sent
    const req = (secure ? https : http).request(
      u,
      { method: 'POST', agent: false, headers: { ...headers, 'content-length': Buffer.byteLength(body) } },
      res => {
        const bits = [];
        res.on('data', d => bits.push(d));
        res.on('error', end);
        res.on('end', () => end(null, { status: res.statusCode, text: Buffer.concat(bits).toString('utf8') }));
      },
    );
    limit(connectMs, 'no connection');
    req.on('socket', s => {
      if (secure ? s.secureConnecting : s.connecting) s.once(secure ? 'secureConnect' : 'connect', up);
      else up();
    });
    req.on('error', end);
    req.end(body);
  });
}

/** What went wrong, in one line: "fetch failed" on its own says nothing, the reason sits in its cause. */
export function reason(e) {
  const out = [];
  const add = x => {
    const s = String(x ?? '').trim();
    if (s && !out.some(o => o.includes(s))) out.push(s);
  };
  for (let c = e, i = 0; c && i < 5; c = c.cause, i++) {
    add(c.message ?? c);
    if (typeof c.code === 'string') add(c.code);
    for (const x of c.errors || []) add(x?.message || x?.code);
  }
  return out.join(', ') || 'unknown';
}
