// 오류 신고 자동 분류 (매시간 예약 실행)
// 새 신고를 읽어 아는 패턴/새 패턴으로 나누고, 새 패턴이면 운영자 폰으로 즉시 알림.
// 비밀값은 금고 파일에서만 읽는다.
const fs = require('fs');
const ADMIN_KEY = fs.readFileSync('C:/ssabom/appdata/mpc-esc-admin-secret.txt', 'utf8').match(/[0-9a-f]{24,64}/)[0];
const PUB = 'sb_publishable_1Pd6p7r3MRyVQ9vZBABNIg_rv7h71Qh';
const BASE = 'https://idqnxrwrnisxjbovvpli.supabase.co';
const STATE = 'C:/ssabom/appdata/mpc-err-state.json';
const HEARTBEAT = 'C:/ssabom/appdata/mpc-err-heartbeat.txt';
const OPERATOR = '0xf07ab48453b4f97cc15966a6f06f815399ea00c1';

// 아는 패턴(처방 있음) — 새로 분류되면 여기 추가해 나간다
const KNOWN = [
  { sig: /invalid project id/i, name: '조회망 설정 전파 지연', rx: '앱 껐다 켜기 안내 (v12부터 공용망 우선이라 신규 발생 없어야 함 — v12 이상에서 또 나오면 새 패턴 취급)' },
  { sig: /user (rejected|denied|disapproved|cancel+ed)|거절/i, name: '서명·연결 거절', rx: '회원이 지갑에서 취소한 것 — 조치 불필요' },
  { sig: /not a participant/i, name: '판매자 아닌 지갑으로 취소 시도', rx: '앱이 "판매자 지갑이 아닙니다"라고 안내함 — 지갑 전환 안내만' },
  { sig: /proposal expired|session.?expired/i, name: '연결 제안 시간 초과', rx: '지갑 승인 늦음 — 다시 연결하면 됨, 조치 불필요' },
  { sig: /insufficient funds|잔액|gas required/i, name: '가스비(POL) 부족', rx: 'POL 충전 안내' },
  { sig: /HTTP 401|unauthorized/i, name: '지갑 노드 일시 오류', rx: '예비 연결 안내 (기존 확립 해법)' },
  { sig: /timeout|network error|failed to fetch|시간.?초과/i, name: '통신 일시 장애', rx: '재시도 안내' },
  { sig: /could not detect network/i, name: '조회망 연결 실패', rx: '재시도 안내, 반복되면 조회망 점검' },
  { sig: /not set up yet|complete onboarding/i, name: '지갑 확장 설치만 하고 지갑 안 만듦', rx: 'PC 크롬에 트러스트월렛 확장만 깔고 지갑 생성 전 (2026-11-19 id 136) — 지갑 만들기 안내, 조치 불필요' },
];

// 신고 입구는 회원이 로그인 없이 써야 해서 누구나 글을 넣을 수 있다 (2026-12-23 #291: 앱 밖에서 "긴급출금 제안 확인 …" 글을 넣어 알람이 울림).
// 그래서 알람에는 신고 글을 '검증 안 된 회원 글'로만 싣고, 앱 형식이 아니면 글을 싣지 않으며, 주소는 가린다.
const APP_FORMAT = row => /^\d{10}$/.test(String(row.ver)) && /^(TW내장|일반브라우저)/.test(String(row.env)) && /\|rpc:/.test(String(row.env));
const FUNDS_WORDS = /출금|인출|withdraw|멀티시그|multisig|제안|proposal|서명|승인|confirm|upgrade|업그레이드|owner/i;
const mask = s => String(s).replace(/0x[0-9a-fA-F]{4,}/g, '0x…');
function pushLine(row) {
  if (row.ver === '-') return String(row.msg).slice(0, 80);   // 우리가 만든 알림(폭증·체인 제안)
  return `#${row.id} v${row.ver} ${mask(row.msg).slice(0, 60)}`;
}
// 진짜 출금 제안은 신고 글이 아니라 체인에서만 센다 — 신고 글로는 돈 알람이 울리지 않는다
// 전체 제안 수도 같이 본다: 한 시간 안에 서명·실행까지 끝난 제안은 '대기'로는 안 잡힌다
const RPCS = ['https://rpc-mainnet.matic.quiknode.pro', 'https://polygon.drpc.org', 'https://polygon-bor-rpc.publicnode.com', 'https://1rpc.io/matic'];
async function proposals() {
  const { ethers } = require('ethers');
  let last;
  for (const url of RPCS) {
    const req = new ethers.FetchRequest(url); req.timeout = 12000;
    const p = new ethers.JsonRpcProvider(req, 137, { staticNetwork: true });
    try {
      const m = new ethers.Contract('0x944936BF08e9aeB817Dad323Fd4888A9f1D80e87', ['function transactionCount() view returns(uint256)', 'function transactions(uint256) view returns(address,uint256,bytes,bool executed,uint256)'], p);
      const total = Number(await m.transactionCount());
      let pending = 0;
      for (let i = 0; i < total; i++) if (!(await m.transactions(i)).executed) pending++;
      return { total, pending };
    } catch (e) { last = e; } finally { p.destroy(); }
  }
  throw last;
}

async function main() {
  let st = { lastId: 0, seen: {} };
  if (fs.existsSync(STATE)) st = JSON.parse(fs.readFileSync(STATE, 'utf8'));

  const r = await fetch(BASE + '/rest/v1/rpc/esc_err_list', {
    method: 'POST',
    headers: { apikey: PUB, Authorization: 'Bearer ' + PUB, 'Content-Type': 'application/json' },
    body: JSON.stringify({ p_key: ADMIN_KEY, p_after: st.lastId }),
  });
  if (!r.ok) throw new Error('목록 조회 실패 HTTP ' + r.status);
  const rows = await r.json();
  fs.writeFileSync(HEARTBEAT, String(Date.now())); // 새 신고가 없어도 정상 실행 흔적을 남긴다 (멈춤 감시용)

  const news = [];
  const today = new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);   // 새 패턴 알림 횟수는 하루 단위로 센다 (고쳐진 뒤 다시 터진 것을 영원히 조용히 넘기지 않게)
  for (const k of Object.keys(st.seen)) if (!k.startsWith(today + '|')) delete st.seen[k];
  const knownCount = {};
  // 새 제안이 올라왔거나 서명 대기 제안이 남아 있으면 신고와 관계없이 알린다 (2026-12-23 기준 전체 1건: 옛 업그레이드)
  try {
    const { total, pending } = await proposals();
    const base = st.msTotal ?? 1;
    if (total > base) news.push({ ver: '-', env: '-', msg: `🚨 멀티시그에 새 제안 ${total - base}건 (대기 ${pending}건). 직접 올린 게 아니면 서명 금지` });
    else if (pending && !st.seen[today + '|proposal']) news.push({ ver: '-', env: '-', msg: `⚠️ 멀티시그에 서명 대기 제안 ${pending}건. 직접 올린 게 아니면 서명 금지` });
    if (pending) st.seen[today + '|proposal'] = 1;
    st.msTotal = Math.max(base, total); st.msFail = 0;
    console.log(`체인 제안 전체 ${total}건, 대기 ${pending}건`);
  } catch (e) {
    st.msFail = (st.msFail || 0) + 1;
    console.log(`체인 제안 확인 실패 (연속 ${st.msFail}회): ` + (e.shortMessage || e.message));
    if (st.msFail === 6) news.push({ ver: '-', env: '-', msg: '멀티시그 제안 감시가 6시간째 조회에 실패하고 있습니다' });
  }
  for (const row of rows) {
    st.lastId = Math.max(st.lastId, row.id);
    const hit = KNOWN.find(k => k.sig.test(row.msg || ''));
    // v12 미만에서 나온 invalid project id 는 잔존 세션 — 아는 패턴. v12 이상이면 새 패턴으로 격상
    const stale = hit && hit.name.includes('전파 지연') && String(row.ver) >= '2026101112';
    if (hit && !stale) {
      console.log(`[아는 패턴] #${row.id} v${row.ver} ${hit.name} — ${hit.rx} | ${String(row.msg).slice(0, 60)}`);
      knownCount[hit.name] = (knownCount[hit.name] || 0) + 1;
      continue;
    }
    // 새 패턴: 정규화 서명으로 중복 묶기
    const sig = today + '|' + String(row.msg || '').toLowerCase().replace(/0x[0-9a-f]+/g, '0x…').replace(/\d+/g, 'N').slice(0, 80);
    console.log(`[새 패턴] #${row.id} v${row.ver} ${row.env} | ${String(row.msg).slice(0, 90)}`);
    // 앱 형식이 아닌 글은 문구를 바꿔 가며 넣을 수 있으니 문구별이 아니라 하루 1번으로 묶는다
    if (!APP_FORMAT(row)) { console.log(`[가짜 의심] #${row.id} 앱 형식 아님 — 알림 안 함`); continue; }
    if (FUNDS_WORDS.test(String(row.msg))) { console.log(`[돈·서명 문구] #${row.id} 신고 글로는 알리지 않음 (체인 제안은 따로 확인)`); continue; }
    st.seen[sig] = (st.seen[sig] || 0) + 1;
    if (st.seen[sig] <= 2) news.push(row); // 같은 패턴 알림은 2회까지만 (알림 폭주 방지)
  }

  // 아는 패턴이라도 한 번에 많이 쏟아지면(넓은 패턴 'timeout' 같은 것이 장애를 가리지 않게) 폭증으로 알린다
  const BURST = 20;
  for (const [name, n] of Object.entries(knownCount)) {
    if (n >= BURST && (st.seen[today + '|burst|' + name] || 0) < 1) {
      st.seen[today + '|burst|' + name] = 1;
      news.push({ ver: '-', env: '-', msg: `${name} ${n}건이 한 시간에 몰림 (아는 패턴이지만 폭증)` });
    }
  }

  if (news.length) {
    const webpush = require('web-push');
    const keyFile = fs.readFileSync('C:/ssabom/appdata/mpc-vapid-keys.txt', 'utf8');
    const pub = [...keyFile.matchAll(/VAPID_PUBLIC=(\S+)/g)].pop()[1];
    const priv = [...keyFile.matchAll(/VAPID_PRIVATE=(\S+)/g)].pop()[1];
    webpush.setVapidDetails('mailto:bag8516@gmail.com', pub, priv);
    const dr = await fetch(BASE + '/functions/v1/esc-push-send', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dump: true, key: ADMIN_KEY }),
    });
    // 운영자 지갑 주소로 구독한 기기 중 미리 등록한 기기에만 보낸다 (notify-op.js·daily-audit 과 같은 규칙, 2026-12-11)
    const allow = fs.readFileSync('C:/ssabom/appdata/mpc-op-endpoints.txt', 'utf8').split(/\r?\n/).map(x => x.trim()).filter(x => /^[0-9a-f]{16}$/.test(x));
    const hash = e => require('crypto').createHash('sha256').update(e).digest('hex').slice(0, 16);
    const subs = (((await dr.json()).subs) || []).filter(s => s.wallet === OPERATOR && allow.includes(hash(s.endpoint)));
    const body = news.slice(0, 2).map(pushLine).join('\n').slice(0, 170);
    let sent = 0;
    for (const s of subs) {
      try {
        await webpush.sendNotification(
          { endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } },
          JSON.stringify({ title: news.some(n => n.ver !== '-') ? `회원 오류 신고 ${news.length}건 (누구나 보낼 수 있는 글)` : 'MPC 에스크로 점검', body }),
        );
        sent++;
      } catch (e) { console.error('알림 개별 실패:', e.statusCode || e.message); }
    }
    console.log(sent ? `운영자 알림 발송 (${sent}건)` : '⚠️ 운영자 알림 발송 실패');
    if (!sent) throw new Error('운영자 알림을 못 보냄 (상태를 저장하지 않아 다음에 다시 시도)');   // lastId 를 앞으로 보내면 이 알림이 영영 사라진다
  }
  fs.writeFileSync(STATE, JSON.stringify(st));
  console.log(`처리 완료: ${rows.length}건 (새 패턴 알림 대상 ${news.length}건)`);
}

module.exports = { pushLine, APP_FORMAT, FUNDS_WORDS, proposals };
// 재시도는 스크립트 안에서 (새 명령을 만들면 허용 창이 떠서 무인 실행이 멈춘다)
if (require.main === module) (async () => {
  for (let a = 1; a <= 2; a++) {
    try { await main(); return; }
    catch (e) {
      console.log(`⚠️ 오류 분류 ${a}/2회 실패:`, e.message);
      if (a < 2) await new Promise(r => setTimeout(r, 2 * 60 * 1000));
    }
  }
  console.log('⚠️ 오류 분류 실패: 2회 모두 실패');
  process.exit(1);
})();
