// ============================================================
//  대리입찰톡 인증 중계 Worker (auth-proxy)
//  ------------------------------------------------------------
//  목적: 로그인/회원가입 등 "비밀번호가 오가는" 처리를 서버(Worker)
//        에서만 수행한다. 브라우저는 더 이상 users/admins 컬렉션을
//        직접 읽지 않는다 → Firestore 규칙을 잠글 수 있게 된다.
//
//  Firestore 접근은 Firebase '서비스 계정'으로 발급한 액세스 토큰을
//  사용하므로 보안 규칙(잠금)을 우회한다(서버 권한).
//
//  필요한 시크릿(Cloudflare):
//    FIREBASE_SA        서비스 계정 JSON 전체 (문자열)
//    ADMIN_MIGRATE_KEY  일괄 마이그레이션 보호용 임의 문자열
//
//  엔드포인트(POST):
//    /login            {userId, password, userType}
//    /signup           {userData}
//    /change-password  {userId, currentPassword, newPassword}
//    /check-id         {userId}
//    /check-email      {email}
//    /migrate-passwords {key}   (관리자용: 평문→해시 일괄 변환)
// ============================================================

const FS_PROJECT = 'bid-tok';
const FS_BASE = `https://firestore.googleapis.com/v1/projects/${FS_PROJECT}/databases/(default)/documents`;

// 허용 출처(Origin) — 인증 엔드포인트이므로 명시적 허용만
const ALLOWED_ORIGINS = [
  'https://bid-tok.kr',
  'https://www.bid-tok.kr',
  'https://lim5342.github.io',
  'http://localhost:3000',
  'http://localhost:8080',
  'http://127.0.0.1:5500',
];

function corsHeadersFor(request) {
  const origin = request.headers.get('Origin') || '';
  const allow = ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0];
  return {
    'Access-Control-Allow-Origin': allow,
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Vary': 'Origin',
  };
}

function json(body, status, cors) {
  return new Response(JSON.stringify(body), {
    status: status || 200,
    headers: { ...cors, 'Content-Type': 'application/json' },
  });
}

// ── base64url 유틸 ─────────────────────────────────────────
function b64urlFromBytes(bytes) {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function b64urlFromStr(str) {
  return b64urlFromBytes(new TextEncoder().encode(str));
}
function bytesFromB64(b64) {
  const bin = atob(b64.replace(/-/g, '+').replace(/_/g, '/'));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

// ============================================================
//  서비스 계정 → 액세스 토큰 (RS256 JWT 교환), 메모리 캐시
// ============================================================
let _tokenCache = { token: null, exp: 0 };

async function getAccessToken(env) {
  const now = Math.floor(Date.now() / 1000);
  if (_tokenCache.token && _tokenCache.exp - 60 > now) return _tokenCache.token;

  const sa = JSON.parse(env.FIREBASE_SA);
  const scope = 'https://www.googleapis.com/auth/datastore';
  const header = { alg: 'RS256', typ: 'JWT' };
  const claim = {
    iss: sa.client_email,
    scope,
    aud: sa.token_uri || 'https://oauth2.googleapis.com/token',
    iat: now,
    exp: now + 3600,
  };
  const unsigned = `${b64urlFromStr(JSON.stringify(header))}.${b64urlFromStr(JSON.stringify(claim))}`;

  // PEM(private_key) → CryptoKey (PKCS8)
  const pem = sa.private_key
    .replace(/-----BEGIN PRIVATE KEY-----/, '')
    .replace(/-----END PRIVATE KEY-----/, '')
    .replace(/\s+/g, '');
  const keyData = bytesFromB64(pem);
  const cryptoKey = await crypto.subtle.importKey(
    'pkcs8', keyData,
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false, ['sign']
  );
  const sigBuf = await crypto.subtle.sign(
    'RSASSA-PKCS1-v1_5', cryptoKey, new TextEncoder().encode(unsigned)
  );
  const jwt = `${unsigned}.${b64urlFromBytes(new Uint8Array(sigBuf))}`;

  const res = await fetch(sa.token_uri || 'https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: `grant_type=${encodeURIComponent('urn:ietf:params:oauth:grant-type:jwt-bearer')}&assertion=${jwt}`,
  });
  if (!res.ok) {
    const t = await res.text();
    throw new Error('토큰 발급 실패: ' + t);
  }
  const data = await res.json();
  _tokenCache = { token: data.access_token, exp: now + (data.expires_in || 3600) };
  return _tokenCache.token;
}

// ============================================================
//  Firestore REST 헬퍼 (서버 토큰 사용 → 규칙 우회)
// ============================================================
function fieldsToObj(fields) {
  if (!fields) return {};
  const obj = {};
  for (const [k, v] of Object.entries(fields)) {
    if ('stringValue' in v) obj[k] = v.stringValue;
    else if ('integerValue' in v) obj[k] = parseInt(v.integerValue, 10);
    else if ('doubleValue' in v) obj[k] = v.doubleValue;
    else if ('booleanValue' in v) obj[k] = v.booleanValue;
    else if ('nullValue' in v) obj[k] = null;
    else if ('timestampValue' in v) obj[k] = v.timestampValue;
    else if ('arrayValue' in v) {
      obj[k] = (v.arrayValue.values || []).map(av => {
        if ('stringValue' in av) return av.stringValue;
        if ('integerValue' in av) return parseInt(av.integerValue, 10);
        if ('booleanValue' in av) return av.booleanValue;
        if ('mapValue' in av) return fieldsToObj(av.mapValue.fields);
        return null;
      });
    } else if ('mapValue' in v) obj[k] = fieldsToObj(v.mapValue.fields);
    else obj[k] = Object.values(v)[0];
  }
  return obj;
}
function objToFields(obj) {
  const fields = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v === null || v === undefined) fields[k] = { nullValue: null };
    else if (typeof v === 'boolean') fields[k] = { booleanValue: v };
    else if (typeof v === 'number') fields[k] = Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v };
    else if (Array.isArray(v)) fields[k] = { arrayValue: { values: v.map(i => ({ stringValue: String(i) })) } };
    else if (typeof v === 'object') fields[k] = { mapValue: { fields: objToFields(v) } };
    else fields[k] = { stringValue: String(v) };
  }
  return fields;
}

async function fsQueryByField(token, collection, field, value) {
  const res = await fetch(`${FS_BASE}:runQuery`, {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      structuredQuery: {
        from: [{ collectionId: collection }],
        where: {
          fieldFilter: {
            field: { fieldPath: field },
            op: 'EQUAL',
            value: { stringValue: String(value) },
          },
        },
        limit: 5,
      },
    }),
  });
  if (!res.ok) throw new Error(`쿼리 실패(${res.status}): ${await res.text()}`);
  const rows = await res.json();
  const out = [];
  for (const r of rows) {
    if (!r.document) continue;
    out.push({ id: r.document.name.split('/').pop(), ...fieldsToObj(r.document.fields) });
  }
  return out;
}

async function fsCreate(token, collection, data) {
  const res = await fetch(`${FS_BASE}/${collection}`, {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ fields: objToFields(data) }),
  });
  if (!res.ok) throw new Error(`생성 실패(${res.status}): ${await res.text()}`);
  const j = await res.json();
  return { id: j.name.split('/').pop(), ...data };
}

async function fsPatch(token, collection, id, data) {
  const mask = Object.keys(objToFields(data)).map(k => `updateMask.fieldPaths=${encodeURIComponent(k)}`).join('&');
  const res = await fetch(`${FS_BASE}/${collection}/${encodeURIComponent(id)}?${mask}`, {
    method: 'PATCH',
    headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ fields: objToFields(data) }),
  });
  if (!res.ok) throw new Error(`수정 실패(${res.status}): ${await res.text()}`);
  return true;
}

async function fsListAll(token, collection) {
  let items = [], pageToken = null;
  for (let p = 0; p < 20; p++) {
    let url = `${FS_BASE}/${collection}?pageSize=300`;
    if (pageToken) url += `&pageToken=${pageToken}`;
    const res = await fetch(url, { headers: { 'Authorization': `Bearer ${token}` } });
    if (!res.ok) throw new Error(`목록 실패(${res.status})`);
    const j = await res.json();
    (j.documents || []).forEach(d => items.push({ id: d.name.split('/').pop(), ...fieldsToObj(d.fields) }));
    pageToken = j.nextPageToken;
    if (!pageToken) break;
  }
  return items;
}

// ============================================================
//  비밀번호 해싱 (PBKDF2-SHA256)
//  저장형식:  pbkdf2$<iterations>$<saltB64url>$<hashB64url>
// ============================================================
const PBKDF2_ITER = 100000; // Cloudflare Workers 최대 지원치(10만). 초과 시 Web Crypto 오류.

async function fsGetDoc(token, collection, id) {
  const res = await fetch(`${FS_BASE}/${collection}/${encodeURIComponent(id)}`, { headers: { 'Authorization': `Bearer ${token}` } });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`단건조회 실패(${res.status})`);
  const j = await res.json();
  return { id: j.name.split('/').pop(), ...fieldsToObj(j.fields) };
}
async function fsSetDoc(token, collection, id, data) {
  const res = await fetch(`${FS_BASE}/${collection}/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ fields: objToFields(data) }),
  });
  if (!res.ok) throw new Error(`저장 실패(${res.status}): ${await res.text()}`);
  return true;
}
async function fsDelete(token, collection, id) {
  const res = await fetch(`${FS_BASE}/${collection}/${encodeURIComponent(id)}`, {
    method: 'DELETE', headers: { 'Authorization': `Bearer ${token}` },
  });
  if (!res.ok && res.status !== 404) throw new Error(`삭제 실패(${res.status})`);
  return true;
}

async function hashPassword(password) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const baseKey = await crypto.subtle.importKey(
    'raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits']
  );
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt, iterations: PBKDF2_ITER, hash: 'SHA-256' },
    baseKey, 256
  );
  return `pbkdf2$${PBKDF2_ITER}$${b64urlFromBytes(salt)}$${b64urlFromBytes(new Uint8Array(bits))}`;
}

function timingSafeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// stored 가 해시형식이면 검증, 아니면(레거시 평문) 평문 비교
async function verifyPassword(password, stored) {
  if (typeof stored !== 'string') return { ok: false, legacy: false };
  if (stored.startsWith('pbkdf2$')) {
    const [, iterStr, saltB64, hashB64] = stored.split('$');
    const salt = bytesFromB64(saltB64);
    const baseKey = await crypto.subtle.importKey(
      'raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits']
    );
    const bits = await crypto.subtle.deriveBits(
      { name: 'PBKDF2', salt, iterations: parseInt(iterStr, 10), hash: 'SHA-256' },
      baseKey, 256
    );
    const got = b64urlFromBytes(new Uint8Array(bits));
    return { ok: timingSafeEqual(got, hashB64), legacy: false };
  }
  // 레거시 평문 저장분
  return { ok: timingSafeEqual(String(password), stored), legacy: true };
}

function sanitizeUser(u) {
  const { password, tempPassword, ...safe } = u;
  return safe;
}

// ============================================================
//  세션 토큰 (HMAC-SHA256) — 로그인 시 발급, 명단 조회 시 권한 확인
// ============================================================
function b64urlToStr(b64) { return new TextDecoder().decode(bytesFromB64(b64)); }

async function hmacSign(secret, msg) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(msg));
  return b64urlFromBytes(new Uint8Array(sig));
}
async function makeSession(env, payload) {
  const body = { ...payload, exp: Math.floor(Date.now() / 1000) + 60 * 60 * 24 * 30 }; // 30일
  const p = b64urlFromStr(JSON.stringify(body));
  const sig = await hmacSign(env.WORKER_SECRET || 'dev-secret', p);
  return p + '.' + sig;
}
async function verifySession(env, tokenStr) {
  if (!tokenStr || tokenStr.indexOf('.') < 0) return null;
  const [p, sig] = tokenStr.split('.');
  const expect = await hmacSign(env.WORKER_SECRET || 'dev-secret', p);
  if (!timingSafeEqual(sig, expect)) return null;
  let payload;
  try { payload = JSON.parse(b64urlToStr(p)); } catch { return null; }
  if (!payload || (payload.exp && payload.exp < Math.floor(Date.now() / 1000))) return null;
  return payload;
}
// ── 관리자 등급 판정 (마스터/직원) ──
//    bootv1 또는 admins 문서 role/level==='master' 이면 마스터. 그 외 직원(staff).
function adminLevel(admin) {
  if (!admin) return 'staff';
  if (admin.id === 'bootv1' || admin.userId === 'bootv1' || admin.role === 'master' || admin.level === 'master') return 'master';
  return 'staff';
}
// ── 감사 로그 기록 (누가·언제·무엇) — 실패해도 본 작업엔 영향 없음 ──
async function writeAudit(token, entry) {
  try { await fsCreate(token, 'auditLogs', { ...entry, at: new Date().toISOString() }); }
  catch (e) { console.error('audit log 실패:', e.message || e); }
}

// 신청 법원명 정규화 (지방법원 ↔ 지법)
function normCourt(v) { return String(v || '').replace(/지방법원/g, '지법').replace(/\s+/g, ' ').trim(); }
function normType(v) {
  const s = String(v || '').toLowerCase().trim();
  if (s === 'realtor' || s.includes('공인중개') || s.includes('매수신청') || s.includes('중개')) return 'realtor';
  if (s === 'lawyer' || s.includes('법무')) return 'lawyer';
  return '';
}

// ============================================================
//  쿠폰(채널 추적 + 할인) 설정
//    · 할인 코드: 정상가 132,000에서 33,000원 차감 → 결제 99,000원 (전문가 정산 132,000, 차액 회사 부담)
//    · boostv(수강생): 1회 완전 무료
//    · 악용 차단: 휴대폰 번호 1개당 "코드 종류 불문" 평생 1회만
// ============================================================
const COUPONS = {
  '0909':   { channel: '대장옥션',   type: 'amount', discount: 33000},
  '0915':   { channel: '유튜브',     type: 'amount', discount: 33000},
  '0919':   { channel: '카페',       type: 'amount', discount: 33000},
  '0922':   { channel: '블로그',     type: 'amount', discount: 33000},
  '0925':   { channel: '인스타그램', type: 'amount', discount: 33000},
  '0987':   { channel: '인스타광고', type: 'amount', discount: 33000},
  'boostv': { channel: '수강생',     type: 'free',   discount: null },
};
const COUPON_END = Date.parse('2026-12-31T23:59:59+09:00');            // 쿠폰 공통 종료일(이후 발급 불가·자동 만료)
const COUPON_ISSUE_DEADLINE = COUPON_END;                              // 발급 마감 = 종료일 (기존 참조 호환용 별칭)
const COUPON_TOTAL_LIMIT = 100;                                        // 선착순 발급 한도(폭주 방지)

function couponLookup(codeRaw) {
  if (!codeRaw) return null;
  const code = String(codeRaw).trim();
  const key = Object.keys(COUPONS).find(k => k.toLowerCase() === code.toLowerCase());
  return key ? { code: key, ...COUPONS[key] } : null;
}
function normPhone(p) { return String(p || '').replace(/[^0-9]/g, ''); }

// ============================================================
//  라우팅
// ============================================================
export default {
  async fetch(request, env) {
    const cors = corsHeadersFor(request);
    if (request.method === 'OPTIONS') return new Response(null, { headers: cors });

    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';

    if (request.method === 'GET' && path === '/') {
      return json({ ok: true, service: 'bidtok-auth-proxy', sa_configured: !!env.FIREBASE_SA }, 200, cors);
    }
    if (request.method !== 'POST') {
      return new Response('Method Not Allowed', { status: 405, headers: cors });
    }

    let body;
    try { body = await request.json(); }
    catch { return json({ success: false, message: '잘못된 요청 형식입니다.' }, 400, cors); }

    try {
      const token = await getAccessToken(env);

      // ── 로그인 ─────────────────────────────────────────
      if (path === '/login') {
        const { userId, password, userType } = body;
        if (!userId || !password) return json({ success: false, message: '아이디와 비밀번호를 입력해주세요.' }, 200, cors);

        const found = await fsQueryByField(token, 'users', 'userId', userId);
        const user = found[0];
        if (!user) return json({ success: false, message: '존재하지 않는 아이디입니다.' }, 200, cors);
        if (userType && user.userType !== userType) return json({ success: false, message: '회원 유형이 일치하지 않습니다.' }, 200, cors);

        const chk = await verifyPassword(password, user.password);
        if (!chk.ok) return json({ success: false, message: '비밀번호가 올바르지 않습니다.' }, 200, cors);

        // 승인대기(pending)·재승인(re_review) 전문가도 로그인 허용 (마이페이지에서 승인대기 화면)
        if (user.status === 'setup_pending') return json({ success: false, message: '계정 설정이 완료되지 않았습니다.' }, 200, cors);
        if (user.status === 'blocked') return json({ success: false, message: '이용이 제한된 계정입니다.' }, 200, cors);
        if (user.status === 'withdrawn') return json({ success: false, message: '탈퇴한 계정입니다.' }, 200, cors);

        // 레거시 평문 → 로그인 성공 시 해시로 자동 업그레이드
        if (chk.legacy) {
          try {
            const newHash = await hashPassword(password);
            await fsPatch(token, 'users', user.id, { password: newHash, pwUpgradedAt: new Date().toISOString() });
          } catch (e) { /* 업그레이드 실패해도 로그인은 진행 */ }
        }

        const session = await makeSession(env, { uid: user.id, userId: user.userId, role: user.userType });
        return json({ success: true, user: sanitizeUser(user), session }, 200, cors);
      }

      // ── 관리자 로그인 ──────────────────────────────────
      if (path === '/admin-login') {
        const { adminId, password } = body;
        // 관리자 문서ID(=로그인 아이디)로 조회, 없으면 userId 필드로 폴백
        // (보안: 하드코딩 마스터 비번 폴백 제거 — 반드시 admins 문서로만 인증)
        let admin = await fsGetDoc(token, 'admins', adminId);
        if (!admin) { const f = await fsQueryByField(token, 'admins', 'userId', adminId); admin = f[0]; }
        if (!admin) return json({ success: false, message: '존재하지 않는 관리자입니다.' }, 200, cors);
        const chk = await verifyPassword(password, admin.pw);
        if (!chk.ok) return json({ success: false, message: '비밀번호가 올바르지 않습니다.' }, 200, cors);
        if (chk.legacy) {
          try {
            const newHash = await hashPassword(password);
            await fsPatch(token, 'admins', admin.id, { pw: newHash, pwUpgradedAt: new Date().toISOString() });
          } catch (e) {}
        }
        const { pw, ...safe } = admin;
        const level = adminLevel(admin);
        const session = await makeSession(env, { uid: admin.id, adminId: admin.name || admin.id, role: 'admin', level });
        await writeAudit(token, { action: 'admin_login', adminId: admin.name || admin.id, level });
        return json({ success: true, admin: { ...safe, level }, session }, 200, cors);
      }

      // ── 회원가입 ───────────────────────────────────────
      if (path === '/signup') {
        const userData = body.userData || body;
        if (!userData.userId || !userData.password) return json({ success: false, message: '필수 정보가 누락되었습니다.' }, 200, cors);

        const dupId = await fsQueryByField(token, 'users', 'userId', userData.userId);
        if (dupId.length) return json({ success: false, message: '이미 사용 중인 아이디입니다.' }, 200, cors);
        if (userData.email) {
          const dupEmail = await fsQueryByField(token, 'users', 'email', userData.email);
          if (dupEmail.length) return json({ success: false, message: '이미 사용 중인 이메일입니다.' }, 200, cors);
        }

        const data = {
          ...userData,
          password: await hashPassword(userData.password),
          createdAt: new Date().toISOString(),
          status: userData.status || (userData.userType === 'expert' ? 'pending' : 'active'),
        };
        // ── 쿠폰 채널 귀속(가입 시 코드 입력) — 받기(발급)로 카운트 ──
        const cInfo = couponLookup(userData.coupon || userData.coupon_code);
        delete data.coupon;
        delete data.coupon_code; delete data.coupon_channel; delete data.coupon_used; delete data.coupon_claimed; delete data.coupon_registered_at;
        let _grantNewClaim = false;
        const _ph = normPhone(userData.phone);
        if (cInfo && Date.now() <= COUPON_ISSUE_DEADLINE) {
          const _redeemed = _ph ? await fsGetDoc(token, 'couponRedemptions', _ph) : null;
          const _alreadyClaim = _ph ? await fsGetDoc(token, 'couponClaims', _ph) : null;
          if (_redeemed) {
            // 이미 사용한 번호 → 쿠폰 미부여
          } else if (_alreadyClaim) {
            // 이미 받은 번호 → 같은 쿠폰 보관(중복 카운트 안 함)
            const cur = couponLookup(_alreadyClaim.code) || cInfo;
            data.coupon_code = cur.code; data.coupon_channel = cur.channel;
            data.coupon_registered_at = new Date().toISOString(); data.coupon_claimed = true; data.coupon_used = false;
          } else {
            const _cc = (await fsListAll(token, 'couponClaims')).length;
            if (_cc < COUPON_TOTAL_LIMIT) {
              data.coupon_code = cInfo.code; data.coupon_channel = cInfo.channel;
              data.coupon_registered_at = new Date().toISOString(); data.coupon_claimed = true; data.coupon_used = false;
              _grantNewClaim = true;
            } // else 소진 → 미부여
          }
        }
        const created = await fsCreate(token, 'users', data);
        if (_grantNewClaim) {
          const _key = _ph || ('uid_' + created.id);
          try { await fsSetDoc(token, 'couponClaims', _key, { code: cInfo.code, channel: cInfo.channel, userId: created.id, userDocId: created.id, at: new Date().toISOString(), viaSignup: true }); } catch (e) {}
        }
        return json({ success: true, message: '회원가입이 완료되었습니다.', user: sanitizeUser(created), coupon: data.coupon_code ? { channel: data.coupon_channel } : null }, 200, cors);
      }

      // ── 아이디 중복확인 ────────────────────────────────
      if (path === '/check-id') {
        const dup = await fsQueryByField(token, 'users', 'userId', body.userId);
        return json({ available: dup.length === 0 }, 200, cors);
      }

      // ── 이메일 중복확인 ────────────────────────────────
      if (path === '/check-email') {
        const dup = await fsQueryByField(token, 'users', 'email', body.email);
        return json({ available: dup.length === 0 }, 200, cors);
      }

      // ── 쿠폰 검증 (공개) — 코드 유효/발행기한/번호중복 확인 + 할인가 계산 ──
      //    body: { code, phone?, baseAmount? }
      if (path === '/coupon-validate') {
        const info = couponLookup(body.code);
        if (!info) return json({ valid: false, message: '유효하지 않은 쿠폰 코드입니다.' }, 200, cors);
        if (Date.now() > COUPON_ISSUE_DEADLINE) {
          return json({ valid: false, message: '쿠폰 발행 기간이 종료되었습니다.', channel: info.channel }, 200, cors);
        }
        // 선착순 전체 한도(100명) — "받기(발급)" 수 기준으로 잔여 계산
        const claimCount = (await fsListAll(token, 'couponClaims')).length;
        const ph = normPhone(body.phone);
        // 이미 받은/사용한 번호면 잔여와 무관하게 본인은 계속 사용 가능
        const myClaim = ph ? await fsGetDoc(token, 'couponClaims', ph) : null;
        if (!myClaim && claimCount >= COUPON_TOTAL_LIMIT) {
          return json({ valid: false, soldOut: true, channel: info.channel, remaining: 0,
            message: `쿠폰이 모두 소진되었습니다. (선착순 ${COUPON_TOTAL_LIMIT}명 마감)` }, 200, cors);
        }
        // 이미 사용(결제 소진)한 번호는 차단
        if (ph) {
          const red = await fsGetDoc(token, 'couponRedemptions', ph);
          if (red) return json({ valid: false, alreadyUsed: true, channel: info.channel,
            message: '이미 쿠폰 혜택을 받은 번호입니다. (1인 1회, 코드 종류 무관)' }, 200, cors);
        }
        const base = Number(body.baseAmount) || 0;
        const final = info.type === 'free' ? 0 : Math.max(0, base - info.discount);
        return json({ valid: true, channel: info.channel, type: info.type, free: info.type === 'free',
          discount: info.type === 'free' ? base : info.discount, final, remaining: Math.max(0, COUPON_TOTAL_LIMIT - claimCount) }, 200, cors);
      }

      // ── 쿠폰 받기(발급) (세션 필요) — 로그인 사용자 계정에 쿠폰 저장 ──
      //    body: { session, code }
      //    · 검증: 코드유효 + 발행기한 + 선착순잔여 + 번호중복(미사용) + 계정중복
      //    · 실제 할인은 결제 시 /coupon-redeem 에서 확정(여기선 보관만)
      if (path === '/coupon-claim') {
        const sess = await verifySession(env, body.session);
        if (!sess) return json({ success: false, message: '로그인이 필요합니다.' }, 401, cors);
        const info = couponLookup(body.code);
        if (!info) return json({ success: false, message: '유효하지 않은 쿠폰 코드입니다.' }, 200, cors);
        if (Date.now() > COUPON_ISSUE_DEADLINE) return json({ success: false, message: '쿠폰 발행 기간이 종료되었습니다.' }, 200, cors);

        const uid = sess.uid;
        const user = await fsGetDoc(token, 'users', uid);
        if (!user) return json({ success: false, message: '회원 정보를 찾을 수 없습니다.' }, 200, cors);
        // 이미 쿠폰을 사용한 계정
        if (user.coupon_used) return json({ success: false, alreadyUsed: true, message: '이미 쿠폰을 사용한 계정입니다. (계정당 1회)' }, 200, cors);
        const ph = normPhone(user.phone);
        const claimKey = ph || ('uid_' + uid);
        // 이미 사용(결제 소진)한 번호는 재발급 불가
        if (ph) {
          const red = await fsGetDoc(token, 'couponRedemptions', ph);
          if (red) return json({ success: false, alreadyUsed: true, message: '이미 쿠폰 혜택을 받은 번호입니다. (1인 1회)' }, 200, cors);
        }
        // 이미 받아둔 쿠폰이 있으면 그대로 반환(중복 발급/중복 카운트 방지)
        const myClaim = await fsGetDoc(token, 'couponClaims', claimKey);
        if (myClaim || (user.coupon_code && user.coupon_claimed && !user.coupon_used)) {
          const curCode = (myClaim && myClaim.code) || user.coupon_code;
          const cur = couponLookup(curCode);
          await fsPatch(token, 'users', uid, { coupon_code: curCode, coupon_channel: (cur && cur.channel) || user.coupon_channel, coupon_claimed: true });
          const claimCount0 = (await fsListAll(token, 'couponClaims')).length;
          return json({ success: true, already: true, channel: (cur && cur.channel) || user.coupon_channel,
            type: (cur && cur.type) || '', remaining: Math.max(0, COUPON_TOTAL_LIMIT - claimCount0),
            message: '이미 받은 쿠폰이 있습니다. 마이페이지에서 확인하세요.' }, 200, cors);
        }
        // 선착순 발급 한도(100명) 체크
        const claimCount = (await fsListAll(token, 'couponClaims')).length;
        if (claimCount >= COUPON_TOTAL_LIMIT) return json({ success: false, soldOut: true, message: `쿠폰이 모두 소진되었습니다. (선착순 ${COUPON_TOTAL_LIMIT}명 마감)` }, 200, cors);

        const nowIso = new Date().toISOString();
        // 발급 카운트 기록 + 유저 문서 보관
        await fsSetDoc(token, 'couponClaims', claimKey, { code: info.code, channel: info.channel, userId: sess.userId || uid, userDocId: uid, at: nowIso });
        await fsPatch(token, 'users', uid, {
          coupon_code: info.code, coupon_channel: info.channel,
          coupon_registered_at: nowIso, coupon_claimed: true, coupon_used: false
        });
        return json({ success: true, channel: info.channel, type: info.type, free: info.type === 'free',
          discount: info.type === 'free' ? null : info.discount, registeredAt: nowIso,
          remaining: Math.max(0, COUPON_TOTAL_LIMIT - (claimCount + 1)),
          message: `${info.channel} 쿠폰을 받았습니다.` }, 200, cors);
      }

      // ── 쿠폰 사용 처리 (세션 필요) — 실제 혜택 확정 + 번호/계정 잠금 ──
      //    body: { session, code, phone, applicationId?, baseAmount? }
      //    · 결제형(amount): 토스 결제 성공 후 호출 → 사용기록만 남김
      //    · 무료형(boostv): 신청건을 즉시 결제완료(무료)로 마감 + 사용기록
      if (path === '/coupon-redeem') {
        const sess = await verifySession(env, body.session);
        if (!sess) return json({ success: false, message: '로그인이 필요합니다.' }, 401, cors);
        const info = couponLookup(body.code);
        if (!info) return json({ success: false, message: '유효하지 않은 쿠폰입니다.' }, 200, cors);
        const ph = normPhone(body.phone);
        if (!ph) return json({ success: false, message: '휴대폰 번호가 필요합니다.' }, 200, cors);

        // 1) 번호 중복(코드 종류 불문) 차단
        const red = await fsGetDoc(token, 'couponRedemptions', ph);
        if (red) return json({ success: false, alreadyUsed: true, message: '이미 쿠폰 혜택을 받은 번호입니다. (1인 1회)' }, 200, cors);

        // 1-1) 선착순 전체 한도(100명) 소진 차단
        const usedCount = (await fsListAll(token, 'couponRedemptions')).length;
        if (usedCount >= COUPON_TOTAL_LIMIT) return json({ success: false, soldOut: true, message: `쿠폰이 모두 소진되었습니다. (선착순 ${COUPON_TOTAL_LIMIT}명 마감)` }, 200, cors);

        // 2) 계정 중복 차단 + 사용기한 체크
        const uid = sess.uid;
        const user = await fsGetDoc(token, 'users', uid);
        if (user && user.coupon_used) return json({ success: false, alreadyUsed: true, message: '이미 쿠폰을 사용한 계정입니다. (계정당 1회)' }, 200, cors);
        if (Date.now() > COUPON_END) {
          return json({ success: false, expired: true, message: '쿠폰 사용 기간이 종료되었습니다. (마감 2026-12-31)' }, 200, cors);
        }

        // 3) 신청건/금액
        const appId = body.applicationId || '';
        const app = appId ? await fsGetDoc(token, 'applications', appId) : null;
        const base = Number(body.baseAmount) || Number(app && app.service_fee) || 0;
        const final = info.type === 'free' ? 0 : Math.max(0, base - info.discount);
        const nowIso = new Date().toISOString();

        // 4) 사용기록 잠금 (번호키 문서 — 재가입/탈퇴해도 유지)
        await fsSetDoc(token, 'couponRedemptions', ph, {
          code: info.code, channel: info.channel, type: info.type,
          userId: sess.userId || uid, userDocId: uid, applicationId: appId,
          usedAt: nowIso, free: info.type === 'free'
        });
        // 5) 계정 잠금
        if (user) await fsPatch(token, 'users', uid, { coupon_used: true, coupon_used_at: nowIso, coupon_channel: info.channel, coupon_code: info.code });
        // 6) 신청건 기록 (무료형은 즉시 결제완료 마감)
        if (app) {
          const patch = { coupon_code: info.code, coupon_channel: info.channel,
            discount_amount: info.type === 'free' ? base : info.discount, final_amount: final };
          if (info.type === 'free') { patch.status = '결제완료'; patch.payment_status = '무료쿠폰'; patch.paid_at = nowIso; patch.service_fee = 0; }
          await fsPatch(token, 'applications', appId, patch);
        }
        return json({ success: true, final, free: info.type === 'free', channel: info.channel }, 200, cors);
      }

      // ── 쿠폰 복구 (관리자 전용) — 중개사/법원 사정 취소 시 번호 잠금 해제 ──
      if (path === '/coupon-restore') {
        const sess = await verifySession(env, body.session);
        if (!sess || sess.role !== 'admin') return json({ success: false, message: '관리자 권한이 필요합니다.' }, 403, cors);
        const ph = normPhone(body.phone);
        if (!ph) return json({ success: false, message: '휴대폰 번호를 입력해주세요.' }, 200, cors);

        const red = await fsGetDoc(token, 'couponRedemptions', ph);
        let restoredCode = red ? (red.code || '') : '';
        let restoredChannel = red ? (red.channel || '') : '';
        // 1) 번호 사용기록 삭제 → 잠금 해제
        if (red) await fsDelete(token, 'couponRedemptions', ph);
        // 2) 계정의 coupon_used 플래그 해제 (쿠폰 보유 상태는 유지)
        //    사용기록(red)의 계정ID 우선 → 없으면 전화번호를 '정규화 비교'로 매칭 (010-xxxx-xxxx 형식도 OK)
        let userRestored = false;
        const _resetUser = async (u) => {
          if (!u || !u.id) return;
          await fsPatch(token, 'users', u.id, { coupon_used: false, coupon_used_at: null, coupon_restored_at: new Date().toISOString() });
          userRestored = true;
          if (!restoredCode) restoredCode = u.coupon_code || '';
          if (!restoredChannel) restoredChannel = u.coupon_channel || '';
        };
        if (red && red.userDocId) {
          const u = await fsGetDoc(token, 'users', red.userDocId);
          if (u) await _resetUser(u);
        }
        if (!userRestored) {
          const allUsers = await fsListAll(token, 'users');
          for (const u of allUsers) {
            if (u && normPhone(u.phone) === ph) await _resetUser(u);
          }
        }
        if (!red && !userRestored) {
          return json({ success: false, message: '해당 번호의 쿠폰 사용 기록이 없습니다. 번호를 다시 확인해주세요. (예: 010-1234-5678)' }, 200, cors);
        }
        await writeAudit(token, { action: 'coupon-restore', by: (sess.userId || sess.uid || 'admin'), target: ph, detail: '쿠폰 복구(번호 잠금 해제) ' + (restoredChannel || '') + ' ' + (restoredCode || '') });
        return json({ success: true, phone: ph, code: restoredCode, channel: restoredChannel, message: '쿠폰이 복구되었습니다. 이 번호로 다시 쿠폰을 사용할 수 있습니다.' }, 200, cors);
      }

      // ── 비밀번호 변경 ──────────────────────────────────
      if (path === '/change-password') {
        const { userId, currentPassword, newPassword } = body;
        if (!userId || !newPassword) return json({ success: false, message: '필수 정보가 누락되었습니다.' }, 200, cors);
        const found = await fsQueryByField(token, 'users', 'userId', userId);
        const user = found[0];
        if (!user) return json({ success: false, message: '사용자를 찾을 수 없습니다.' }, 200, cors);
        const chk = await verifyPassword(currentPassword, user.password);
        if (!chk.ok) return json({ success: false, message: '현재 비밀번호가 올바르지 않습니다.' }, 200, cors);
        await fsPatch(token, 'users', user.id, { password: await hashPassword(newPassword), updatedAt: new Date().toISOString() });
        return json({ success: true, message: '비밀번호가 변경되었습니다.' }, 200, cors);
      }

      // ── 전문가 초기설정: 토큰으로 계정 조회 ────────────
      if (path === '/setup-lookup') {
        const found = await fsQueryByField(token, 'users', 'setupToken', body.token);
        const user = found[0];
        if (!user) return json({ success: false, message: '초대 링크를 찾을 수 없습니다.' }, 200, cors);
        return json({ success: true, user: sanitizeUser(user) }, 200, cors);
      }

      // ── 전문가 초기설정: 아이디+비밀번호+프로필 저장 ────
      if (path === '/complete-setup') {
        const { token: setupToken, userId, password, profile } = body;
        if (!setupToken || !userId || !password) return json({ success: false, message: '필수 정보가 누락되었습니다.' }, 200, cors);
        const found = await fsQueryByField(token, 'users', 'setupToken', setupToken);
        const user = found[0];
        if (!user) return json({ success: false, message: '유효하지 않은 초대 링크입니다.' }, 200, cors);
        // 아이디 중복 확인(본인 제외)
        const dup = await fsQueryByField(token, 'users', 'userId', userId);
        if (dup.some(u => u.id !== user.id)) return json({ success: false, message: '이미 사용 중인 아이디입니다.' }, 200, cors);
        const patch = { userId, password: await hashPassword(password), updatedAt: new Date().toISOString() };
        if (profile && typeof profile === 'object') {
          for (const [k, v] of Object.entries(profile)) {
            if (k === 'password' || k === 'pw') continue;
            patch[k] = v;
          }
        }
        await fsPatch(token, 'users', user.id, patch);
        return json({ success: true, message: '설정이 완료되었습니다.' }, 200, cors);
      }

      // ── 계정 찾기 (이메일+휴대폰 일치 확인) ────────────
      //    비번찾기 1단계: 매칭되면 userId/이름(마스킹)만 반환.
      if (path === '/find-account') {
        const { email, phone } = body;
        const norm = s => String(s || '').replace(/[^0-9]/g, '');
        let candidates = [];
        if (email) candidates = await fsQueryByField(token, 'users', 'email', email);
        else if (phone) candidates = await fsQueryByField(token, 'users', 'phone', phone);
        const match = candidates.find(u => u.userType !== 'admin' && (!phone || norm(u.phone) === norm(phone)) && (!email || u.email === email));
        if (!match) return json({ success: false, message: '일치하는 계정이 없습니다.' }, 200, cors);
        const maskName = n => (n && n.length > 1) ? n[0] + '*'.repeat(n.length - 1) : (n || '');
        const maskId = id => (id && id.length > 3) ? id.slice(0, 3) + '*'.repeat(id.length - 3) : (id || '');
        return json({ success: true, userId: match.userId, name: maskName(match.name), maskedUserId: maskId(match.userId), userType: match.userType }, 200, cors);
      }

      // ── 비밀번호 재설정 (휴대폰 본인인증 후) ───────────
      //    현재 비밀번호를 모르는 흐름(비번찾기·전문가 초기설정).
      //    저장된 phone 과 일치할 때만 재설정 허용(최소 방어).
      if (path === '/reset-password') {
        const { userId, phone, newPassword, extra } = body;
        if (!userId || !newPassword) return json({ success: false, message: '필수 정보가 누락되었습니다.' }, 200, cors);
        const found = await fsQueryByField(token, 'users', 'userId', userId);
        const user = found[0];
        if (!user) return json({ success: false, message: '사용자를 찾을 수 없습니다.' }, 200, cors);
        const norm = s => String(s || '').replace(/[^0-9]/g, '');
        if (phone && user.phone && norm(phone) !== norm(user.phone)) {
          return json({ success: false, message: '본인 정보가 일치하지 않습니다.' }, 200, cors);
        }
        const patch = { password: await hashPassword(newPassword), tempPassword: false, updatedAt: new Date().toISOString() };
        if (extra && typeof extra === 'object') {
          for (const [k, v] of Object.entries(extra)) {
            if (k === 'password' || k === 'pw') continue; // 비번은 위에서 해시로만
            patch[k] = v;
          }
        }
        await fsPatch(token, 'users', user.id, patch);
        return json({ success: true, message: '비밀번호가 재설정되었습니다.' }, 200, cors);
      }

      // ── 관리자: 평문 비밀번호 일괄 해시 마이그레이션 ────
      if (path === '/migrate-passwords') {
        if (!env.ADMIN_MIGRATE_KEY || body.key !== env.ADMIN_MIGRATE_KEY) {
          return json({ success: false, message: '권한이 없습니다.' }, 403, cors);
        }
        const users = await fsListAll(token, 'users');
        let migrated = 0, skipped = 0;
        for (const u of users) {
          if (typeof u.password === 'string' && u.password && !u.password.startsWith('pbkdf2$')) {
            await fsPatch(token, 'users', u.id, { password: await hashPassword(u.password), pwMigratedAt: new Date().toISOString() });
            migrated++;
          } else skipped++;
        }
        // admins 컬렉션(pw)도 처리
        const admins = await fsListAll(token, 'admins');
        let adminMigrated = 0;
        for (const a of admins) {
          if (typeof a.pw === 'string' && a.pw && !a.pw.startsWith('pbkdf2$')) {
            await fsPatch(token, 'admins', a.id, { pw: await hashPassword(a.pw), pwMigratedAt: new Date().toISOString() });
            adminMigrated++;
          }
        }
        return json({ success: true, users_migrated: migrated, users_skipped: skipped, admins_migrated: adminMigrated }, 200, cors);
      }

      // ── 신청 목록 조회 (권한별) ───────────────────────────
      //    admin: 전체 / expert: 내 배정 + 미배정 공개풀 / client: 내 신청
      if (path === '/list-applications') {
        const sess = await verifySession(env, body.session);
        if (!sess) return json({ success: false, message: '로그인이 필요합니다.' }, 401, cors);
        const all = await fsListAll(token, 'applications');
        let list = [];
        if (sess.role === 'admin') {
          list = all;
        } else if (sess.role === 'expert') {
          const myId = sess.userId || sess.uid;
          list = all.filter(a => {
            if (a.assigned_expert_id === myId) return true;               // 내 배정건
            if (a.assigned_expert_id) return false;                        // 남이 가져간 건 제외
            const isPaid = a.payment_status === '결제완료' || a.payment_status === '무료매칭' || !!a.paid_at;
            return isPaid || a.status === '매칭중';                         // 미배정 결제완료 공개풀
          });
        } else { // client
          const myId = sess.userId || sess.uid;
          list = all.filter(a => a.userId === myId || a.user_id === myId);
        }
        return json({ success: true, data: list }, 200, cors);
      }

      // ── 회원 목록 조회 (관리자 전용) ──────────────────────
      if (path === '/list-users') {
        const sess = await verifySession(env, body.session);
        if (!sess || sess.role !== 'admin') return json({ success: false, message: '관리자 권한이 필요합니다.' }, 403, cors);
        const users = (await fsListAll(token, 'users')).filter(u => !u.deleted).map(sanitizeUser);
        return json({ success: true, data: users }, 200, cors);
      }

      // ── 문서 삭제 (관리자 전용) ───────────────────────────
      if (path === '/delete-doc') {
        const sess = await verifySession(env, body.session);
        if (!sess || sess.role !== 'admin') return json({ success: false, message: '관리자 권한이 필요합니다.' }, 403, cors);
        if (sess.level !== 'master') return json({ success: false, message: '삭제는 마스터 관리자만 가능합니다. (직원 계정은 삭제할 수 없습니다)' }, 403, cors);
        const { collection, id } = body;
        if (!collection || !id) return json({ success: false, message: '필수 정보가 누락되었습니다.' }, 200, cors);
        if (!['users', 'applications', 'experts', 'adminNotifications'].includes(collection)) {
          return json({ success: false, message: '허용되지 않은 컬렉션입니다.' }, 403, cors);
        }
        if (collection === 'users' || collection === 'experts') {
          await fsPatch(token, collection, id, { deleted: true, deletedAt: new Date().toISOString(), deletedBy: sess.adminId });
          await writeAudit(token, { action: 'soft_delete', collection, targetId: id, adminId: sess.adminId, level: sess.level });
          return json({ success: true, soft: true }, 200, cors);
        }
        await fsDelete(token, collection, id);
        await writeAudit(token, { action: 'delete', collection, targetId: id, adminId: sess.adminId, level: sess.level });
        return json({ success: true }, 200, cors);
      }

      // ── 직원 관리자 지정 (마스터 전용) ────────────────────
      if (path === '/grant-admin') {
        const sess = await verifySession(env, body.session);
        if (!sess || sess.role !== 'admin') return json({ success: false, message: '관리자 권한이 필요합니다.' }, 403, cors);
        if (sess.level !== 'master') return json({ success: false, message: '관리자 지정은 마스터만 가능합니다.' }, 403, cors);
        const { targetUserId } = body;
        const found = await fsQueryByField(token, 'users', 'userId', targetUserId);
        const u = found[0];
        if (!u) return json({ success: false, message: '사용자를 찾을 수 없습니다.' }, 200, cors);
        await fsSetDoc(token, 'admins', u.userId, {
          name: u.name || u.userId, userId: u.userId, pw: u.password || '', role: 'staff', grantedAt: new Date().toISOString()
        });
        await writeAudit(token, { action: 'grant_admin', targetId: u.userId, adminId: sess.adminId, level: sess.level });
        return json({ success: true, name: u.name }, 200, cors);
      }

      // ── 직원(부관리자) 계정 직접 생성 (마스터 전용) ──
      //    body: { session, adminId, password, name }  — 유저 없이 admins에 staff 계정 생성
      if (path === '/create-staff-admin') {
        const sess = await verifySession(env, body.session);
        if (!sess || sess.role !== 'admin') return json({ success: false, message: '관리자 권한이 필요합니다.' }, 403, cors);
        if (sess.level !== 'master') return json({ success: false, message: '직원 계정 생성은 마스터만 가능합니다.' }, 403, cors);
        const { adminId, password, name } = body;
        if (!adminId || !password) return json({ success: false, message: '아이디와 비밀번호가 필요합니다.' }, 200, cors);
        const exist = await fsGetDoc(token, 'admins', adminId);
        if (exist) return json({ success: false, message: '이미 존재하는 관리자 아이디입니다.' }, 200, cors);
        await fsSetDoc(token, 'admins', adminId, {
          name: name || adminId, userId: adminId, pw: await hashPassword(password),
          role: 'staff', level: 'staff', createdAt: new Date().toISOString(), createdBy: sess.adminId
        });
        await writeAudit(token, { action: 'create_staff_admin', targetId: adminId, adminId: sess.adminId, level: sess.level });
        return json({ success: true, adminId, name: name || adminId }, 200, cors);
      }

      // ── 직원(부관리자) 비밀번호 재설정 (마스터 전용) ──
      //    body: { session, adminId, newPassword }
      if (path === '/reset-staff-password') {
        const sess = await verifySession(env, body.session);
        if (!sess || sess.role !== 'admin') return json({ success: false, message: '관리자 권한이 필요합니다.' }, 403, cors);
        if (sess.level !== 'master') return json({ success: false, message: '비밀번호 재설정은 마스터만 가능합니다.' }, 403, cors);
        const { adminId, newPassword } = body;
        if (!adminId || !newPassword) return json({ success: false, message: '아이디와 새 비밀번호가 필요합니다.' }, 200, cors);
        if (adminId === 'bootv1') return json({ success: false, message: '마스터 계정은 여기서 재설정할 수 없습니다. (내 정보에서 변경)' }, 200, cors);
        const target = await fsGetDoc(token, 'admins', adminId);
        if (!target) return json({ success: false, message: '해당 관리자 계정을 찾을 수 없습니다.' }, 200, cors);
        await fsPatch(token, 'admins', adminId, { pw: await hashPassword(newPassword), pwResetAt: new Date().toISOString(), pwResetBy: sess.adminId });
        await writeAudit(token, { action: 'reset_staff_password', targetId: adminId, adminId: sess.adminId, level: sess.level });
        return json({ success: true, adminId }, 200, cors);
      }

      // ── 관리자 권한 해제 (마스터 전용) ────────────────────
      if (path === '/revoke-admin') {
        const sess = await verifySession(env, body.session);
        if (!sess || sess.role !== 'admin') return json({ success: false, message: '관리자 권한이 필요합니다.' }, 403, cors);
        if (sess.level !== 'master') return json({ success: false, message: '관리자 해제는 마스터만 가능합니다.' }, 403, cors);
        const { targetUserId } = body;
        if (targetUserId === 'bootv1' || targetUserId === 'dajangtv') return json({ success: false, message: '기본 마스터 계정은 해제할 수 없습니다.' }, 200, cors);
        await fsDelete(token, 'admins', targetUserId);
        await writeAudit(token, { action: 'revoke_admin', targetId: targetUserId, adminId: sess.adminId, level: sess.level });
        return json({ success: true }, 200, cors);
      }

      // ── 감사 로그 조회 (마스터 전용) ──
      if (path === '/list-audit') {
        const sess = await verifySession(env, body.session);
        if (!sess || sess.role !== 'admin') return json({ success: false, message: '관리자 권한이 필요합니다.' }, 403, cors);
        if (sess.level !== 'master') return json({ success: false, message: '감사 로그는 마스터만 볼 수 있습니다.' }, 403, cors);
        const logs = (await fsListAll(token, 'auditLogs')).sort((a, b) => String(b.at || '').localeCompare(String(a.at || ''))).slice(0, 300);
        return json({ success: true, data: logs }, 200, cors);
      }

      // ── 삭제된(소프트) 회원/전문가 조회 (마스터 전용) ──
      if (path === '/list-deleted') {
        const sess = await verifySession(env, body.session);
        if (!sess || sess.role !== 'admin' || sess.level !== 'master') return json({ success: false, message: '마스터 권한이 필요합니다.' }, 403, cors);
        const users = (await fsListAll(token, 'users')).filter(u => u.deleted).map(sanitizeUser);
        return json({ success: true, data: users }, 200, cors);
      }

      // ── 소프트 삭제 복원 (마스터 전용) ──
      if (path === '/restore-doc') {
        const sess = await verifySession(env, body.session);
        if (!sess || sess.role !== 'admin' || sess.level !== 'master') return json({ success: false, message: '마스터 권한이 필요합니다.' }, 403, cors);
        const { collection, id } = body;
        if (!['users', 'experts'].includes(collection)) return json({ success: false, message: '허용되지 않은 컬렉션입니다.' }, 403, cors);
        await fsPatch(token, collection, id, { deleted: false, restoredAt: new Date().toISOString(), restoredBy: sess.adminId });
        await writeAudit(token, { action: 'restore', collection, targetId: id, adminId: sess.adminId, level: sess.level });
        return json({ success: true }, 200, cors);
      }

      // ── 전체 데이터 백업 (마스터 전용) — 다운로드용 ──
      if (path === '/backup-data') {
        const sess = await verifySession(env, body.session);
        if (!sess || sess.role !== 'admin' || sess.level !== 'master') return json({ success: false, message: '마스터 권한이 필요합니다.' }, 403, cors);
        const [users, applications] = await Promise.all([fsListAll(token, 'users'), fsListAll(token, 'applications')]);
        await writeAudit(token, { action: 'backup_download', adminId: sess.adminId, level: sess.level, detail: `users:${users.length} apps:${applications.length}` });
        return json({ success: true, at: new Date().toISOString(), users: users.map(sanitizeUser), applications }, 200, cors);
      }

      // ── 새 의뢰 → 자격 전문가에게 문자 알림 (결제완료 후 호출) ──
      if (path === '/notify-new-order') {
        const app = await fsGetDoc(token, 'applications', body.applicationId);
        if (!app) return json({ success: false, message: '신청 정보를 찾을 수 없습니다.' }, 200, cors);
        // 서버가 상태를 '매칭중'으로 보장 (클라이언트 세션/조회 실패와 무관하게 동작)
        if (!app.assigned_expert_id && app.status !== '진행중' && app.status !== '매칭완료') {
          try { await fsPatch(token, 'applications', body.applicationId, { status: '매칭중', match_stage: 'awaiting_accept', updatedAt: new Date().toISOString() }); } catch (e) {}
        }
        const wantType = normType(app.expert_type || app.expertType);
        const appCourt = normCourt(app.court);
        const users = await fsListAll(token, 'users');
        const eligible = users.filter(u => {
          if (u.deleted) return false;
          if (u.userType !== 'expert' || u.status !== 'active') return false;
          const ut = normType(u.expertType || u.expertTypeLabel);
          if (wantType && ut && ut !== wantType) return false; // 유형 미기재 전문가는 법원 매칭만으로 포함
          const courts = [...(Array.isArray(u.selectedCourts) ? u.selectedCourts : []),
                          ...(Array.isArray(u.serviceRegions) ? u.serviceRegions : (u.serviceRegions ? [u.serviceRegions] : []))].map(normCourt);
          return courts.some(c => c && (c === appCourt || c.includes(appCourt) || appCourt.includes(c)));
        });
        const SMS_URL = 'https://bidtok-sms-proxy.qkqk5342.workers.dev';
        const targets = eligible.length ? eligible.map(e => ({ name: e.name, phone: e.phone }))
                                        : [{ name: '관리자', phone: '01083445342' }];
        await Promise.all(targets.map(t => t.phone ? fetch(SMS_URL, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ type: 'expert_new_request', to: t.phone,
            data: { name: t.name, court: app.court, caseNumber: app.case_number, bidDate: app.bid_date } })
        }).catch(e => console.error('SMS 발송 실패:', t.phone, e.message || e)) : Promise.resolve()));
        return json({ success: true, notified: eligible.length }, 200, cors);
      }

      // ── 관리자 목록 조회 (관리자 전용) ─────────────────────
      if (path === '/list-admins') {
        const sess = await verifySession(env, body.session);
        if (!sess || sess.role !== 'admin') return json({ success: false, message: '관리자 권한이 필요합니다.' }, 403, cors);
        const admins = (await fsListAll(token, 'admins')).map(a => { const { pw, ...safe } = a; return safe; });
        return json({ success: true, data: admins }, 200, cors);
      }

      // ── 관리자 본인 비밀번호 변경 (관리자 전용) ─────────────
      if (path === '/change-admin-password') {
        const sess = await verifySession(env, body.session);
        if (!sess || sess.role !== 'admin') return json({ success: false, message: '관리자 권한이 필요합니다.' }, 403, cors);
        const { currentPassword, newPassword } = body;
        if (!newPassword) return json({ success: false, message: '새 비밀번호가 필요합니다.' }, 200, cors);
        const adminId = sess.uid;
        const admin = await fsGetDoc(token, 'admins', adminId);
        if (!admin) return json({ success: false, message: '관리자 정보를 찾을 수 없습니다.' }, 200, cors);
        const chk = await verifyPassword(currentPassword, admin.pw);
        if (!chk.ok) return json({ success: false, message: '현재 비밀번호가 올바르지 않습니다.' }, 200, cors);
        await fsPatch(token, 'admins', adminId, { pw: await hashPassword(newPassword), pwChangedAt: new Date().toISOString() });
        return json({ success: true, message: '비밀번호가 변경되었습니다.' }, 200, cors);
      }

      // ── 단건 조회 (로그인 필요) users/applications ────────
      if (path === '/db-get') {
        const sess = await verifySession(env, body.session);
        if (!sess) return json({ success: false, message: '로그인이 필요합니다.' }, 401, cors);
        const { collection, id } = body;
        if (!['users', 'applications'].includes(collection)) return json({ success: false, message: '허용되지 않은 컬렉션입니다.' }, 403, cors);
        const doc = await fsGetDoc(token, collection, id);
        if (!doc) return json({ success: true, data: null }, 200, cors);
        return json({ success: true, data: collection === 'users' ? sanitizeUser(doc) : doc }, 200, cors);
      }

      // ── 문서 생성 (로그인 필요) ────────────────────────────
      if (path === '/db-create') {
        const sess = await verifySession(env, body.session);
        if (!sess) return json({ success: false, message: '로그인이 필요합니다.' }, 401, cors);
        const { collection, data } = body;
        if (collection === 'applications') {
          const d = { ...(data || {}) };
          if (sess.role !== 'admin') { d.userId = sess.userId || sess.uid; }  // 소유자 강제
          const created = await fsCreate(token, 'applications', d);
          return json({ success: true, data: created }, 200, cors);
        }
        if (collection === 'adminNotifications') {
          const created = await fsCreate(token, 'adminNotifications', data || {});
          return json({ success: true, data: created }, 200, cors);
        }
        return json({ success: false, message: '허용되지 않은 생성입니다.' }, 403, cors);
      }

      // ── 문서 수정 (로그인 필요, 컬렉션별 권한) ──────────────
      if (path === '/db-update') {
        const sess = await verifySession(env, body.session);
        if (!sess) return json({ success: false, message: '로그인이 필요합니다.' }, 401, cors);
        const { collection, id, data } = body;
        const upd = { ...(data || {}) };
        if (collection === 'users') {
          const isSelf = (sess.uid === id) || (sess.userId && String(sess.userId) === String(id));
          if (sess.role !== 'admin' && !isSelf) return json({ success: false, message: '수정 권한이 없습니다.' }, 403, cors);
          if (sess.role !== 'admin') { delete upd.password; delete upd.pw; delete upd.userType; delete upd.status; delete upd.role; }
          await fsPatch(token, 'users', id, upd);
          return json({ success: true }, 200, cors);
        }
        if (collection === 'applications') {
          // 유효 세션(관리자/의뢰인/전문가)이면 허용 — 익명 변조 차단이 목적
          await fsPatch(token, 'applications', id, upd);
          // 의뢰인 취소 요청 → 배정된 전문가에게 "취소 요청" 문자 (입찰 전 반드시 확인)
          if (upd.payment_cancel_requested === true || upd.payment_status === '취소신청') {
            try {
              const full = await fsGetDoc(token, 'applications', id);
              const expId = full && full.assigned_expert_id;
              const expName = full && full.expert_name;
              let expPhone = '';
              if (expId) {
                const exp = await fsGetDoc(token, 'users', String(expId)).catch(() => null);
                if (exp && exp.phone) expPhone = exp.phone;
              }
              if (!expPhone && expName) {
                const us = await fsListAll(token, 'users');
                const m = us.find(u => u.name === expName && u.phone);
                if (m) expPhone = m.phone;
              }
              if (expPhone) {
                await fetch('https://bidtok-sms-proxy.qkqk5342.workers.dev', {
                  method: 'POST', headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ type: 'expert_cancel', to: expPhone, data: {
                    name: expName || '', court: (full && full.court) || '', caseNumber: (full && full.case_number) || ''
                  } })
                });
              }
            } catch (e) { console.error('전문가 취소알림 SMS 발송 실패:', e.message || e); }
          }
          // 전문가 수임 확정 → 의뢰인에게 "매칭완료" 문자 (서버가 보장, 세션/클라 실패와 무관)
          if (upd.assigned_expert_id && (upd.status === '진행중' || upd.status === '매칭완료')) {
            try {
              const full = await fsGetDoc(token, 'applications', id);
              if (full && full.phone) {
                await fetch('https://bidtok-sms-proxy.qkqk5342.workers.dev', {
                  method: 'POST', headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ type: 'client_assigned', to: full.phone, data: {
                    name: full.applicant_name || '', expertName: upd.expert_name || full.expert_name || '', appId: String(id).slice(-8).toUpperCase()
                  } })
                });
              }
            } catch (e) { console.error('의뢰인 배정완료 SMS 발송 실패:', e.message || e); }
          }
          return json({ success: true }, 200, cors);
        }
        return json({ success: false, message: '허용되지 않은 수정입니다.' }, 403, cors);
      }

      // ── 문서 삭제 (로그인 필요, 소유자/관리자) ──────────────
      if (path === '/db-delete') {
        const sess = await verifySession(env, body.session);
        if (!sess) return json({ success: false, message: '로그인이 필요합니다.' }, 401, cors);
        const { collection, id } = body;
        if (collection === 'applications') {
          if (sess.role === 'admin') {
            // 관리자의 신청 삭제 = 마스터만
            if (sess.level !== 'master') return json({ success: false, message: '삭제는 마스터 관리자만 가능합니다. (직원 계정 불가)' }, 403, cors);
            await fsDelete(token, 'applications', id);
            await writeAudit(token, { action: 'delete_application', collection, targetId: id, adminId: sess.adminId, level: sess.level });
            return json({ success: true }, 200, cors);
          }
          const app = await fsGetDoc(token, 'applications', id);
          if (!app) return json({ success: true }, 200, cors);
          const myId = sess.userId || sess.uid;
          const owner = app.userId === myId || app.user_id === myId;
          const deletable = ['결제대기', '매칭중', '접수', '신청접수'].includes(app.status) || !app.paid_at;
          if (owner && deletable) { await fsDelete(token, 'applications', id); return json({ success: true }, 200, cors); }
          return json({ success: false, message: '삭제 권한이 없습니다.' }, 403, cors);
        }
        // users/experts/adminNotifications — 관리자 중 "마스터만" 삭제 가능
        if (sess.role !== 'admin') return json({ success: false, message: '삭제 권한이 없습니다.' }, 403, cors);
        if (sess.level !== 'master') return json({ success: false, message: '삭제는 마스터 관리자만 가능합니다. (직원 계정은 삭제할 수 없습니다)' }, 403, cors);
        if (!['users', 'experts', 'adminNotifications'].includes(collection)) return json({ success: false, message: '허용되지 않은 컬렉션입니다.' }, 403, cors);
        // 회원/전문가는 소프트 삭제(되살림 가능). adminNotifications만 실제 삭제.
        if (collection === 'users' || collection === 'experts') {
          await fsPatch(token, collection, id, { deleted: true, deletedAt: new Date().toISOString(), deletedBy: sess.adminId });
          await writeAudit(token, { action: 'soft_delete', collection, targetId: id, adminId: sess.adminId, level: sess.level });
          return json({ success: true, soft: true }, 200, cors);
        }
        await fsDelete(token, collection, id);
        await writeAudit(token, { action: 'delete', collection, targetId: id, adminId: sess.adminId, level: sess.level });
        return json({ success: true }, 200, cors);
      }

      // ── 결제대기 자동 만료 (24시간 경과) ──────────────────────
      //    Cron 또는 관리자 호출용 — 결제대기 상태가 24시간 이상 된 건 삭제
      if (path === '/cleanup-pending') {
        const apps = await fsListAll(token, 'applications');
        const now = Date.now();
        const EXPIRE_MS = 24 * 60 * 60 * 1000; // 24시간
        let expired = 0, errors = 0;
        for (const app of apps) {
          if (app.status !== '결제대기') continue;
          const created = app.createdAt ? new Date(app.createdAt).getTime() : 0;
          if (!created || (now - created) < EXPIRE_MS) continue;
          try {
            await fsDelete(token, 'applications', app.id);
            expired++;
          } catch (e) {
            console.error('결제대기 만료 삭제 실패:', app.id, e.message || e);
            errors++;
          }
        }
        console.log(`[cleanup-pending] 만료 삭제: ${expired}건, 오류: ${errors}건`);
        return json({ success: true, expired, errors }, 200, cors);
      }

      // ── 상태값 자동 전환 (입찰 기일 기준) ──────────────────────
      //    Cron 또는 관리자 호출용 — bid_date 경과 시 상태 자동 전환
      if (path === '/auto-status') {
        const apps = await fsListAll(token, 'applications');
        const today = new Date();
        today.setHours(0, 0, 0, 0);
        const todayStr = today.toISOString().slice(0, 10); // 'YYYY-MM-DD'
        let updated = 0, errors = 0;
        const results = [];
        for (const app of apps) {
          // bid_date 파싱 (YYYY-MM-DD 또는 YYYY.MM.DD 등)
          const bidDateRaw = app.bid_date || app.bidDate || '';
          const bidDate = bidDateRaw.replace(/[.\s]/g, '-').slice(0, 10);
          if (!bidDate || bidDate.length < 8) continue;

          let newStatus = null;
          const reason = [];

          // 입찰 기일이 오늘 이전인 경우만 처리
          if (bidDate < todayStr) {
            if (app.status === '매칭중' && !app.assigned_expert_id) {
              // 기일 경과 + 전문가 미배정 → 만료
              newStatus = '만료';
              reason.push('입찰 기일 경과, 전문가 미배정');
            } else if (app.status === '진행중' && app.assigned_expert_id) {
              // 기일 경과 + 전문가 배정됨 → 완료
              newStatus = '완료';
              reason.push('입찰 기일 경과, 진행완료 처리');
            } else if (app.status === '매칭완료' && app.assigned_expert_id) {
              // 매칭완료 상태에서 기일 경과 → 완료
              newStatus = '완료';
              reason.push('입찰 기일 경과, 매칭완료→완료');
            }
          }

          if (newStatus) {
            try {
              await fsPatch(token, 'applications', app.id, {
                status: newStatus,
                auto_status_reason: reason.join('; '),
                auto_status_at: new Date().toISOString(),
                updatedAt: new Date().toISOString()
              });
              updated++;
              results.push({ id: app.id, from: app.status, to: newStatus, bidDate });
            } catch (e) {
              console.error('상태 전환 실패:', app.id, e.message || e);
              errors++;
            }
          }
        }
        console.log(`[auto-status] 전환: ${updated}건, 오류: ${errors}건`);
        return json({ success: true, updated, errors, details: results }, 200, cors);
      }

      return json({ success: false, message: '알 수 없는 요청 경로입니다: ' + path }, 404, cors);

    } catch (err) {
      console.error('auth-proxy 오류:', err);
      return json({ success: false, message: '서버 오류가 발생했습니다.', detail: String(err.message || err) }, 500, cors);
    }
  },

  // ============================================================
  //  Cloudflare Cron Trigger — 매일 자동 정리/상태 전환
  //  wrangler.toml 에 [triggers] crons = ["0 0 * * *"] 추가 필요
  //  (매일 UTC 00:00 = KST 09:00 실행)
  // ============================================================
  async scheduled(event, env, ctx) {
    console.log('[scheduled] Cron 실행:', new Date().toISOString());
    const baseUrl = 'https://bidtok-auth-proxy.qkqk5342.workers.dev';
    try {
      // 1) 결제대기 24시간 경과 건 자동 삭제
      const cleanupRes = await fetch(`${baseUrl}/cleanup-pending`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({})
      });
      const cleanupResult = await cleanupRes.json();
      console.log('[scheduled] cleanup-pending 결과:', JSON.stringify(cleanupResult));

      // 2) 상태값 자동 전환
      const statusRes = await fetch(`${baseUrl}/auto-status`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({})
      });
      const statusResult = await statusRes.json();
      console.log('[scheduled] auto-status 결과:', JSON.stringify(statusResult));

      // 3) 매일 데이터 카운트 스냅샷 저장 (유실 감지 트립와이어 — backups/{YYYY-MM-DD})
      try {
        const t = await getAccessToken(env);
        const [users, apps] = await Promise.all([fsListAll(t, 'users'), fsListAll(t, 'applications')]);
        const experts = users.filter(u => u.userType === 'expert' && !u.deleted).length;
        const clients = users.filter(u => u.userType !== 'expert' && !u.deleted).length;
        const deletedU = users.filter(u => u.deleted).length;
        const snap = {
          date: new Date().toISOString().slice(0, 10), at: new Date().toISOString(),
          usersTotal: users.length, experts, clients, deletedUsers: deletedU, applications: apps.length
        };
        await fsSetDoc(t, 'backups', snap.date, snap);
        console.log('[scheduled] 백업 스냅샷:', JSON.stringify(snap));
      } catch (e) { console.error('[scheduled] 백업 스냅샷 실패:', e.message || e); }
    } catch (e) {
      console.error('[scheduled] Cron 실행 오류:', e.message || e);
    }
  },
};
