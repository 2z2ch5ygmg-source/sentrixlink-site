// 이용 통계(2026-12-24): sentrixlink.kr에서 셋만 보내요. ① 이 브라우저의 첫 방문 출처 ② 「도입 문의」 누름 ③ 「앱 받기」 누름.
// 연 화면·이름·이메일·문의 내용은 읽지도 보내지도 않아요. 우리 서버(Sentrix) POST /api/usage/v1/events에만 보내고, 외부 분석 도구·쿠키·광고 식별자·기기 지문은 쓰지 않아요.
// 켜는 문: config.json usage_url. 비어 있으면(지금) 요청 0·저장 0이고, 처리방침 화면의 「이용 통계 보내기」 스위치만 움직여요(build.py).
// core는 Sentrix HR 웹 js/usage.js(X-USAGE-HR r3)와 같은 글이고 firstOnly 세 곳만 달라요. 로그인·이용 토큰 부분은 여기서 쓰이지 않아요.
(function (root) {
  "use strict";

  // ---- core (홈페이지 usage.js와 같은 글) ----
  const KEY = {
    queue: "sentrix.usage.queue", iid: "sentrix.usage.iid", sess: "sentrix.usage.sess", off: "sentrix.usage.off",
    pol: "sentrix.usage.pol", rest: "sentrix.usage.rest",
  };
  const PATH = "/api/usage/v1/events";
  const MAX_Q = 500, MAX_SEND = 50, MAX_BYTES = 32000, PENDING = 100, IDLE = 30 * 60e3, OLD = 72 * 3600e3;
  const BACKOFF = [60e3, 300e3, 1800e3], REST = 6 * 3600e3, REST_OFFLINE = 10 * 60e3, TIMEOUT = 15e3, TOKEN_REST = 60e3;

  // 들어온 곳(계약 6장): utm(utm_source 필수) → 다른 사이트 도메인 → 직접. 경로·검색어는 버려요.
  function webSrc(search, referrer, ownHost) {
    let q;
    try { q = new URLSearchParams(search || ""); } catch (e) { q = new URLSearchParams(""); }
    const cut = (k) => String(q.get(k) || "").slice(0, 40);
    if (cut("utm_source")) return { k: "utm", s: cut("utm_source"), m: cut("utm_medium"), c: cut("utm_campaign") };
    const bare = (h) => String(h || "").toLowerCase().replace(/^www\./, "");
    try {
      const host = bare(new URL(referrer).hostname);
      if (host && host !== bare(ownHost) && host.length <= 40 && /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(host)) return { k: "ref", h: host };
    } catch (e) { /* 리퍼러 없음 */ }
    return { k: "direct" };
  }

  // 되돌릴 수 없는 짧은 지문(FNV-1a 32비트 둘). 브라우저 안에서 「같은 사람인가」만 봐요.
  function mark(text) {
    const run = (seed) => {
      let h = seed;
      for (let i = 0; i < text.length; i += 1) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193) >>> 0;
      return h.toString(16).padStart(8, "0");
    };
    return run(0x811c9dc5) + run(0x9747b28c);
  }

  function utf8Bytes(text) {
    if (typeof TextEncoder === "function") return new TextEncoder().encode(text).length;
    return unescape(encodeURIComponent(text)).length;
  }

  // o: product, events {이름: {props 규칙}}, screens Set, url, enabled(), quiet(), who() 로그인한 사람 번호 또는 "",
  //    fetchToken() → Promise<{token, expires_in} | null>, storage, now, timers {set, clear}, fetch, gpc(), online(), version(), src(), random(n), onPolicy()
  function create(o) {
    const now = o.now || (() => Date.now());
    const T = o.timers || { set: (f, ms) => setTimeout(f, ms), clear: (id) => clearTimeout(id) };
    const yes = (f, d) => { try { return f ? Boolean(f()) : d; } catch (e) { return d; } };
    // 저장소는 부를 때마다 다시 시도해요(한 번 실패했다고 버리지 않음). 못 읽으면 undefined, 못 쓰면 false.
    const st = o.storage || null;
    const get = (k) => { try { return st ? st.getItem(k) : undefined; } catch (e) { return undefined; } };
    const set = (k, v) => { try { st.setItem(k, v); return st.getItem(k) === v; } catch (e) { return false; } };
    const del = (k) => { try { st.removeItem(k); } catch (e) { /* 못 지움 */ } };
    const json = (k) => { try { return JSON.parse(get(k) || "null"); } catch (e) { return null; } };

    const pending = [];         // 정책 확인 전 이벤트(메모리만)
    const flying = new Set();   // 보내는 중인 이벤트 "세션:순번"
    let timer = 0, busy = false, asking = null, fails = 0, pauseUntil = 0, hold429 = 0, carrying = false, urgent = false;
    let policy = { max: 20, interval: 30e3 }, lastScreen = "", entry = "", wiped = false;
    let refused = false, restUntil = 0;   // 이 페이지에서 끔 · 쉬는 때(저장하지 못했을 때도 지키게)
    let token = null, tokenAsk = null, tokenRest = 0;   // 이용 토큰 { v, exp, who }

    const policyOn = () => { const p = json(KEY.pol); return Boolean(p && p.on === true); };
    // 보내도 된다고 확인된 상태: 끔 칸이 "0", 또는 아직 아무것도 정해지지 않은 첫 방문(칸도 정책도 없음). 그 밖(모름)은 끔.
    const wanted = () => { const v = get(KEY.off); return !refused && (v === "0" || (v === null && !policyOn())); };
    // 켜는 문이 닫혔거나 브라우저 GPC면 남은 것을 한 번 지우고 아무것도 안 해요.
    const barred = () => {
      const bar = !yes(o.enabled, true) || yes(o.gpc, false);
      if (bar && !wiped) {
        wiped = true;
        if ([KEY.queue, KEY.iid, KEY.sess].some((k) => get(k) !== null)) wipe();
        if (!yes(o.enabled, true)) serverOff();
      }
      if (!bar) wiped = false;
      return bar;
    };
    const on = () => !barred() && wanted() && policyOn();
    const notify = () => { try { if (o.onPolicy) o.onPolicy(); } catch (e) { /* 화면 쪽 실패는 무시 */ } };
    const who = () => { try { return String((o.who && o.who()) || "").trim(); } catch (e) { return ""; } };
    const version = () => { try { const v = String((o.version && o.version()) || "").slice(0, 32); return /^[0-9A-Za-z .()_+-]*$/.test(v) ? v : ""; } catch (e) { return ""; } };
    const hex32 = () => { let v = ""; do { v = o.random(16); } while (new Set(v).size < 4); return v; };
    const iid = () => { let v = get(KEY.iid); if (!/^[0-9a-f]{32}$/.test(v || "")) { v = hex32(); if (!set(KEY.iid, v)) return ""; } return v; };
    const tag = (person) => (person ? mark(iid() + "|" + person) : "");
    const load = () => { const x = json(KEY.queue); return x && Array.isArray(x.q) ? { q: x.q, dropped: x.dropped | 0 } : { q: [], dropped: 0 }; };
    const save = (q) => set(KEY.queue, JSON.stringify(q));
    const idOf = (e) => e.session_id + ":" + e.seq;

    function wipe() {
      [KEY.queue, KEY.iid, KEY.sess].forEach(del);
      pending.length = 0; flying.clear(); carrying = false; urgent = false; lastScreen = ""; token = null;
      if (timer) { T.clear(timer); timer = 0; }
    }
    // 정책을 모르는 상태로(서버 꺼짐·문 닫힘): 사람이 끈 표시("1")만 남겨요.
    function serverOff() { [KEY.pol, KEY.rest].forEach(del); if (get(KEY.off) === "0") del(KEY.off); }
    // 서버가 모으는 중: 값이 보이면 따라가고(키우기만) 안 보이면 기본 20개·30초. 끔 칸과 정책을 저장하지 못하면 false(모으지 않음)
    function setPolicy(header) {
      if (get(KEY.off) !== "0" && !(wanted() && set(KEY.off, "0"))) return false;
      const m = String(header || "").match(/max=(\d+);\s*interval=(\d+)/);
      const p = json(KEY.pol) || {};
      policy = {
        max: Math.min(MAX_SEND, Math.max(20, +p.max || 0, m ? +m[1] : 0)),
        interval: Math.min(600e3, Math.max(30e3, +p.interval || 0, m ? +m[2] * 1000 : 0)),
      };
      const was = p.on === true;
      if (!set(KEY.pol, JSON.stringify({ on: true, max: policy.max, interval: policy.interval })) && !was) return false;
      if (!was) notify();
      return true;
    }
    // 답의 정책 머리. 같은 주소의 답인데 머리가 없으면 서버 수집 꺼짐(false).
    function readPolicy(r) {
      let h = null;
      try { h = r.headers.get("X-Usage-Policy"); } catch (e) { h = null; }
      return h || (r.type === "basic" ? false : "");
    }
    const resting = () => { const at = Math.max(restUntil, +json(KEY.rest) || 0); return at > now() && at - now() <= REST; };
    function rest() { restUntil = now() + (yes(o.online, true) ? REST : REST_OFFLINE); set(KEY.rest, String(restUntil)); }

    // 답이 없는 요청은 15초 뒤 끊어요.
    function timed(start) {
      const ctrl = typeof AbortController === "function" ? new AbortController() : null;
      return new Promise((resolve, reject) => {
        const id = T.set(() => { try { if (ctrl) ctrl.abort(); } catch (e) { /* 무시 */ } reject(new Error("timeout")); }, TIMEOUT);
        const done = (f) => (x) => { T.clear(id); f(x); };
        start(ctrl ? { signal: ctrl.signal } : {}).then(done(resolve), done(reject));
      });
    }
    const request = (init) => timed((signal) => o.fetch(o.url, { method: "POST", credentials: "omit", cache: "no-store", ...signal, ...init }));
    const envelope = (install, dropped, events) => JSON.stringify({ v: 1, product: o.product, platform: "web", app_version: version(), install_id: install, dropped, events });

    function ask() {
      if (asking) return asking;
      if (resting()) { pending.length = 0; return null; }
      const closed = () => { asking = null; pending.length = 0; return false; };
      const failed = () => {
        if (!barred() && wanted()) {
          rest();
          if (!load().q.some((e) => now() - e.t <= OLD)) [KEY.queue, KEY.iid, KEY.sess].forEach(del);   // 꺼진 채 오래됨: 번호도 지움
        }
        return closed();
      };
      asking = Promise.resolve()
        .then(() => request({ headers: { "Content-Type": "application/json" }, body: envelope(hex32(), 0, []) }))
        .then((r) => {
          if (barred() || !wanted()) return closed();   // 묻는 사이 끔: 아무것도 저장하지 않음
          const header = r.status >= 200 && r.status < 300 ? readPolicy(r) : false;
          if (header === false) return failed();
          if (!setPolicy(header)) return failed();
          asking = null; restUntil = 0; del(KEY.rest);
          pending.splice(0).forEach((x) => add(x.name, x.props, x.screen, x.t, x.person, x.hold));
          if (urgent) flush();
          return true;
        })
        .catch(failed);
      return asking;
    }

    // 이용 토큰을 미리 받아 둬요(1분 남으면 새로). 실패하면 1분 쉼.
    const tokenFor = (person) => (token && token.who === person && token.exp - now() > 30e3 ? token.v : "");
    function wantToken(person, fresh) {
      if (!o.fetchToken || !person) return Promise.resolve("");
      if (fresh) token = null;
      if (token && token.who === person && token.exp - now() > 60e3) return Promise.resolve(token.v);
      if (tokenAsk && tokenAsk.person === person) return tokenAsk.run;
      if (now() < tokenRest) return Promise.resolve(tokenFor(person));
      const run = Promise.resolve().then(() => timed((signal) => o.fetchToken(signal))).catch(() => null).then((x) => {
        if (tokenAsk && tokenAsk.run === run) tokenAsk = null;
        if (!x || typeof x.token !== "string" || !(x.expires_in > 0) || who() !== person) { tokenRest = now() + TOKEN_REST; return ""; }
        tokenRest = 0;
        token = { v: x.token, exp: now() + x.expires_in * 1000, who: person };
        return x.token;
      });
      tokenAsk = { person, run };
      return run;
    }

    // 세션: 30분 쉬거나 사람이 바뀌면(로그아웃 포함) 새 번호. 로그인 화면에서 시작한 세션은 로그인한 사람에게 이어져요.
    // 이벤트의 주인: a = 이 사람의 이용 토큰으로 나갈 것, p = 토큰 없이 나갈 이 사람의 것(로그인하기 전 로그인 화면),
    // "?" = 그만둔 로그인의 것(누가 로그인하면 버림). h = 이때까지 주인을 기다림(2단계 인증을 통과하면 a가 됨).
    const ownerOf = (e) => e.a || e.p || "";
    // 다른 사용자·회사의 못 보낸 것을 버려요(보내는 중인 것은 답을 본 뒤에).
    function purge(q, mine) {
      if (!mine) return q;
      const keep = q.q.filter((e) => !ownerOf(e) || ownerOf(e) === mine || flying.has(idOf(e)));
      return { q: keep, dropped: q.dropped + q.q.length - keep.length };
    }
    function add(name, props, screen, t, person, hold) {
      if (!on()) return false;
      const first = !get(KEY.iid);   // firstOnly(홈페이지): 이 브라우저의 첫 방문에만 session_start를 적음
      if (!iid() || (name === "session_start" && !first)) return false;
      const a = tag(person), fresh = [];
      let s = json(KEY.sess);
      if (!s || !/^[0-9a-f]{16}$/.test(s.id || "") || !(s.seq >= 0) || t - (s.last || 0) > IDLE || (s.w && s.w !== a)) {
        s = { id: o.random(8), seq: 0, last: t, w: "" };
        let src = null;
        try { src = o.src && o.src(); } catch (e) { src = null; }
        if (!o.firstOnly || first) fresh.push({ name: "session_start", session_id: s.id, seq: s.seq++, t, props: { src: src || { k: "direct" } } });
      }
      const e = { name, session_id: s.id, seq: s.seq++, t };
      if (screen) e.screen = screen;
      const spec = o.events[name], kept = {};
      for (const key of Object.keys(spec)) if (props && spec[key].includes(props[key])) kept[key] = props[key];
      if (Object.keys(kept).length) e.props = kept;
      if (!a && hold) e.h = t + hold;
      if (name !== "session_start") fresh.push(e);
      const q = purge(load(), a);
      if (a) {
        fresh.forEach((x) => { x.a = a; });
        // 로그인: 이 세션의 로그인 화면은 이 사람의 것이 되고(토큰은 싣지 않음), 기다리던 로그인 성공은 이 사람의 토큰으로 나가요.
        if (!s.w) q.q.filter((x) => x.session_id === s.id && !ownerOf(x)).forEach((x) => { if (!x.h) x.p = a; else if (x.h > now()) { x.a = a; } else x.p = "?"; delete x.h; });
      }
      s.last = Math.max(s.last || 0, t);
      s.w = s.w || a;
      if (!set(KEY.sess, JSON.stringify(s))) return false;   // 순번을 저장하지 못하면 적지 않음(같은 번호가 두 번 쓰이지 않게)
      q.q.push(...fresh);
      if (q.q.length > MAX_Q) { const n = q.q.length - MAX_Q; q.q.splice(0, n); q.dropped += n; }
      if (!save(q)) return false;
      if (person) void wantToken(person);
      schedule();
      return true;
    }
    function track(name, props, screen, hold) {
      try {
        if (!Object.prototype.hasOwnProperty.call(o.events, name) || barred() || !wanted() || yes(o.quiet, false)) return false;
        const code = screen && o.screens.has(screen) ? screen : "";
        if (name === "screen_view" && !code) return false;
        const person = who();
        if (policyOn()) return add(name, props, code, now(), person, hold);
        if (resting()) return false;
        if (pending.length < PENDING) pending.push({ name, props, screen: code, t: now(), person, hold });
        void ask();
      } catch (e) { /* 이용 통계가 실패해도 화면은 그대로 */ }
      return false;
    }
    // 2단계 인증 전에 그만둔 로그인: 그 세션의 것은 지금 토큰 없이 보내고, 못 보낸 채 누가 로그인하면 버려요. 다음 로그인은 새 세션.
    function abandon() {
      pending.length = 0;
      const s = json(KEY.sess), q = load();
      if (!on() || !s || s.w || !q.q.some((e) => e.h)) return;
      q.q.forEach((e) => { if (e.session_id === s.id && !ownerOf(e)) { e.p = "?"; delete e.h; } });
      save(q); del(KEY.sess); lastScreen = "";
      leave();   // 그만두면 페이지를 다시 열 수 있어 keepalive로
    }
    // 화면 코드가 바뀔 때 한 번. 30분 쉬었으면 같은 화면도 새 세션에 다시.
    function screen(code) {
      if (!code || !o.screens.has(code) || barred() || !wanted() || yes(o.quiet, false)) return false;
      const s = json(KEY.sess);
      if (code === lastScreen && !(policyOn() && (!s || now() - (s.last || 0) > IDLE))) return false;
      lastScreen = code;
      const sent = track("screen_view", null, code);
      if (code === "auth.login") { track("login_view", { entry: entry || "first" }, code); entry = ""; }
      return sent;
    }

    function later() { if (!timer) timer = T.set(() => { timer = 0; void flush(); }, policy.interval); }
    function schedule() {
      const person = who();
      if (!busy && ready(load().q, tag(person), person, true).length >= policy.max) void flush(); else later();
    }
    // 보낼 묶음 하나 고르기: 토큰을 실을 것과 안 실을 것을 섞지 않아요. 지금 사람 것은 이용 토큰이 있을 때만, 주인이 따로 있으면 보내지 않음.
    const ready = (q, mine, person, held) => q.filter((e) => {
      const owner = ownerOf(e);
      if (flying.has(idOf(e)) || (e.h && e.h > now())) return false;
      return !owner || (owner === "?" ? !person : owner === mine && (!e.a || held));
    });
    function pick(q, person, held) {
      const mine = tag(person), list = ready(q, mine, person, held);
      const part = [];
      let bytes = 400;
      for (const e of list) {
        if ((e.a || "") !== (list[0].a || "")) continue;
        bytes += utf8Bytes(JSON.stringify(e)) + 1;
        if (part.length >= MAX_SEND || bytes > MAX_BYTES) break;
        part.push(e);
      }
      return { part, own: Boolean(part.length && mine && part[0].a === mine) };
    }
    async function send(part, bearer, person, leaving) {
      const dropped = carrying ? 0 : load().dropped;
      const ids = part.map(idOf);
      ids.forEach((x) => flying.add(x));
      if (dropped) carrying = true;
      const body = envelope(iid(), dropped, part.map((e) => { const { a, p, h, ...x } = e; return x; }));
      const go = (value) => request({
        body, ...(leaving ? { keepalive: true } : {}),
        headers: { "Content-Type": "application/json", ...(value ? { "X-Usage-Token": value } : {}) },
      });
      const settle = (gone) => {
        ids.forEach((x) => flying.delete(x));
        if (dropped) carrying = false;
        if (!gone || !on()) return;
        const names = new Set(ids), q = load();
        save({ q: q.q.filter((e) => !names.has(idOf(e))), dropped: Math.max(0, q.dropped - dropped) });
      };
      try {
        let r = await go(bearer);
        if (r.status === 401 && bearer) {   // 이용 토큰이 끝남: 새로 받아 한 번만 다시. 또 401이면 버림
          const next = await wantToken(person, true);
          if (next && who() === person) r = await go(next);
          else { settle(false); return "wait"; }
        }
        if (r.status >= 200 && r.status < 300) {
          const header = readPolicy(r);
          settle(true);
          if (header === false) { if (on()) { wipe(); serverOff(); rest(); notify(); } return "off"; }
          if (on()) setPolicy(header);
          fails = 0;
          return "ok";
        }
        if (r.status === 429) {
          let s = 0;
          try { s = Number((await r.json()).retry_after_s); } catch (e) { s = 0; }
          hold429 = now() + Math.min(3600, Math.max(1, s > 0 ? s : 60)) * 1000;
          settle(false);
          return "hold";
        }
        if (r.status >= 400 && r.status < 500) { settle(true); return "ok"; }   // 묶음을 버림
        throw new Error("HTTP " + r.status);
      } catch (e) {
        settle(false);
        return "fail";
      }
    }
    function prune() {
      const was = load(), q = purge(was, tag(who())), keep = q.q.filter((e) => now() - e.t <= OLD);
      if (keep.length !== was.q.length) save({ q: keep, dropped: q.dropped + q.q.length - keep.length });
      return keep;
    }
    async function flush() {
      if (timer) { T.clear(timer); timer = 0; }
      if (busy || !on()) return false;
      if (now() < Math.max(pauseUntil, hold429)) { later(); return false; }   // 쉬는 중: 끝날 때까지 30초마다 시각만 봄
      busy = true;
      let result = "";
      try {
        const q = prune(), person = who();
        const waits = Boolean(person) && q.some((e) => e.a === tag(person));
        const held = waits ? await wantToken(person) : "";
        if (!on() || who() !== person) { later(); return false; }
        const { part, own } = pick(load().q, person, Boolean(held));
        if (!part.length) { if (waits) later(); return false; }
        result = await send(part, own ? held : "", person, false);
      } finally {
        busy = false;
        if (result === "hold") T.set(() => { void flush(); }, hold429 - now());
        else if (result === "fail") {   // 1분·5분·30분 뒤, 그다음은 6시간 쉬고 다시 물음(그 사이 꺼졌을 수 있음)
          if (fails < BACKOFF.length) { const w = BACKOFF[fails++]; pauseUntil = now() + w; T.set(() => { void flush(); }, w); }
          else if (on()) { fails = 0; pauseUntil = 0; del(KEY.pol); rest(); notify(); }
        } else if (result && on() && load().q.length) {
          if (urgent && result === "ok" && pick(load().q, who(), true).part.length) void flush(); else schedule();
        } else if (result) urgent = false;
      }
      return result === "ok";
    }
    // 화면을 떠날 때·로그아웃: 지금 가진 토큰으로 keepalive. 보낸 답을 못 보면 큐에 남아 다음 방문 때 다시(서버가 한 번만 셈).
    function leave() {
      try {
        if (!on() || now() < hold429) return 0;
        prune();
        let n = 0;
        for (; n < 2; n += 1) {   // 브라우저가 한 문서에 허락하는 keepalive 합(64KB) 안
          const person = who(), held = tokenFor(person);
          const { part, own } = pick(load().q, person, Boolean(held));
          if (!part.length) break;
          void send(part, own ? held : "", person, true).then((r) => { if (r !== "ok" && r !== "off" && on() && load().q.length) schedule(); });
        }
        return n;
      } catch (e) { return 0; }
    }
    function soon() { urgent = true; if (!asking) void flush(); }

    return {
      track, screen, flush, leave, soon, abandon, wanted, policyOn, barred,
      gpc: () => yes(o.gpc, false),
      // 끄기: 먼저 지우고(자리도 남) 끔을 적어요. 적지 못하면 칸을 지워 「모름 = 끔」으로 남겨요. 켜기도 저장이 확인돼야 켜짐이에요.
      setEnabled(v) {
        if (v) {
          if (policyOn()) refused = !set(KEY.off, "0"); else { del(KEY.off); refused = get(KEY.off) !== null; }
        } else { refused = true; wipe(); if (!set(KEY.off, "1")) del(KEY.off); }
        notify();
      },
      noteEnded(why) { entry = why; lastScreen = ""; },
      resume() { if (on() && prune().length && !timer) schedule(); },
      _queue: load, _pending: () => pending.length, _policy: () => ({ ...policy }),
    };
  }

  function randomHex(win) {
    return (n) => Array.from(win.crypto.getRandomValues(new Uint8Array(n)), (x) => x.toString(16).padStart(2, "0")).join("");
  }
  function browserParts(win) {
    const nav = win.navigator || {};
    let src = { k: "direct" }, storage = null;
    try { src = webSrc(win.location.search, win.document.referrer, win.location.hostname); } catch (e) { /* 직접 */ }
    try { storage = win.localStorage; } catch (e) { storage = null; }
    return {
      storage, random: randomHex(win), fetch: (u, init) => win.fetch(u, init),
      gpc: () => nav.globalPrivacyControl === true, online: () => nav.onLine !== false,
      src: () => { const x = src; src = { k: "direct" }; return x; },
    };
  }
  // ---- core 끝 ----

  const EVENTS = { session_start: {}, cta_click: { cta: ["inquiry", "appstore", "playstore"] } };
  const SCREENS = new Set();   // 연 화면은 보내지 않음
  const pageOf = (pathname) => "/" + String(pathname || "").split("/").filter((x) => x && x !== "index.html").join("/");
  // 첫 방문을 세는 화면. 약관·처리방침은 앱에서 바로 여는 주소라 빼요.
  const counted = (pathname) => ["/", "/sentrix", "/sentrix-hr", "/cp", "/company", "/security", "/contact"].includes(pageOf(pathname));
  function ctaForLink(href, base) {
    let u;
    const here = new URL(base);
    try { u = new URL(href, base); } catch (e) { return ""; }
    if (u.origin === here.origin) return pageOf(u.pathname) === "/contact" && pageOf(here.pathname) !== "/contact" ? "inquiry" : "";
    if (u.hostname === "apps.apple.com") return "appstore";
    return u.hostname === "play.google.com" ? "playstore" : "";
  }
  function install(win) {
    const doc = win.document, base = (win.SL && win.SL.usage) || "", open = /^https?:\/\/[^/]+$/.test(base);
    const core = create({ ...browserParts(win), product: "home", events: EVENTS, screens: SCREENS, url: base + PATH, firstOnly: true, enabled: () => open });
    const barred = core.barred();   // 문이 닫혔거나 GPC면 남은 번호와 기록을 지움(사람이 끈 표시는 남김)
    // 처리방침 9장의 스위치. 켜는 날 전에도 미리 끌 수 있어요.
    const box = doc.querySelector("[data-usage-send]");
    if (box) {
      const show = () => { box.checked = !core.gpc() && core.wanted(); };
      box.disabled = core.gpc();
      show();
      box.addEventListener("change", () => { core.setEnabled(box.checked); show(); });
    }
    if (barred) return core;
    if (counted(win.location.pathname)) core.track("session_start");
    doc.addEventListener("click", (event) => {
      const link = event.target && event.target.closest && event.target.closest("a[href]");
      const cta = link ? ctaForLink(link.getAttribute("href"), win.location.href) : "";
      if (cta) core.track("cta_click", { cta });
    }, true);
    win.addEventListener("pagehide", core.leave);
    doc.addEventListener("visibilitychange", () => { if (doc.visibilityState === "hidden") core.leave(); });
    core.resume();
    return core;
  }

  const api = { create, webSrc, counted, ctaForLink, install, EVENTS, KEY, PATH };
  if (typeof module === "object" && module.exports) module.exports = api;
  else if (root.document) { try { install(root); } catch (e) { /* 이용 통계가 없어도 화면은 그대로 */ } }
})(typeof window !== "undefined" ? window : globalThis);
