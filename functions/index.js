/* =========================================================
   AMC 서버 함수 (fanmath-login)
   resetAcademyPassword — 관리자가 원장님 비밀번호를 새 난수로 재발급
     { academyId: "송우찬수학학원" }  → 한 학원
     { all: true }                     → 해제되지 않은 모든 학원
   원장님이 비밀번호를 바꾼 뒤 잊어버려도 됨 (성적·확인 기록은 그대로)
   appResultsLogin — AMC 앱(inus-7de96) 관리자·원장님이 앱 안 「성적·시상 조회」를 열면
     따로 로그인하지 않고 바로 들어가게 함 (관리자 → 관리자 화면, 원장님 → 자기 학원 화면)
   appAcademyKey — 원장님이 학원 계정으로 AMC 앱에 로그인하면 앱 쪽 원장 계정 열쇠를 돌려줌
     (열쇠는 「원장계정_앱연결.bat」 이 appKeys 에 넣어 둠, 원장님 화면에서는 못 읽음)
   ========================================================= */
const { onCall, HttpsError } = require("firebase-functions/v2/https");
const admin = require("firebase-admin");
const crypto = require("crypto");

admin.initializeApp();
const db = admin.firestore();
const ACADEMY_DOMAIN = "@amc.fanmath.co.kr";

/* 영문 소문자 4자 + 숫자 4자 (l, o, i, 0, 1 제외) */
function randomPassword() {
  const L = "abcdefghjkmnpqrstuvwxyz", D = "23456789", b = crypto.randomBytes(8);
  let s = "";
  for (let i = 0; i < 4; i++) s += L[b[i] % L.length];
  for (let i = 4; i < 8; i++) s += D[b[i] % D.length];
  return s;
}

async function resetOne(snap) {
  const a = snap.data();
  let uid = a.uid;
  try { await admin.auth().getUser(uid); }
  catch (e) { uid = (await admin.auth().getUserByEmail(a.email)).uid; }
  const pw = randomPassword();
  await admin.auth().updateUser(uid, { password: pw });
  const batch = db.batch();
  batch.update(snap.ref, { initialPw: pw, uid: uid });
  const uref = db.collection("academyUsers").doc(uid);
  if ((await uref.get()).exists) batch.update(uref, { pwChangedAt: null });
  await batch.commit();
  return { academyId: snap.id, name: a.name, password: pw };
}

exports.resetAcademyPassword = onCall({ region: "asia-northeast3", timeoutSeconds: 300 }, async (req) => {
  const email = (req.auth && req.auth.token && req.auth.token.email) || "";
  /* 관리자만: 로그인했고 학원 원장 계정이 아닌 사람 (firestore.rules 의 admin() 과 같은 기준) */
  if (!req.auth || !email || email.toLowerCase().endsWith(ACADEMY_DOMAIN)) {
    throw new HttpsError("permission-denied", "관리자만 재발급할 수 있습니다.");
  }
  const data = req.data || {};
  if (data.all) {
    const all = await db.collection("academies").get();
    const out = [], failed = [];
    for (const snap of all.docs) {
      if (snap.data().revoked) continue;
      try { out.push(await resetOne(snap)); }
      catch (e) { failed.push({ academyId: snap.id, name: snap.data().name, error: String(e.message || e) }); }
    }
    return { results: out, failed: failed };
  }
  const academyId = String(data.academyId || "");
  if (!academyId) throw new HttpsError("invalid-argument", "학원이 지정되지 않았습니다.");
  const snap = await db.collection("academies").doc(academyId).get();
  if (!snap.exists) throw new HttpsError("not-found", "학원 계정을 찾지 못했습니다.");
  const r = await resetOne(snap);
  return { name: r.name, academyId: r.academyId, password: r.password };
});

/* =========================================================
   AMC 앱 관리자 → 성적·시상 조회 바로 들어가기
   앱(inus-7de96) 로그인 토큰을 확인하고, 앱에서 관리자(admin)인 사람만
   이 프로젝트에 그 사람용 관리자 계정을 맞춰 두고 일회용 비밀번호를 돌려줌
   ========================================================= */
const APP_PROJECT = "inus-7de96";
const APP_ADMIN_DOMAIN = "@amc-admin.fanmath.co.kr";
const appAdmin = admin.initializeApp({ projectId: APP_PROJECT }, "amc-app");

function oneTimePassword() { return crypto.randomBytes(18).toString("base64url"); }

exports.appResultsLogin = onCall({ region: "asia-northeast3", timeoutSeconds: 30 }, async (req) => {
  const idToken = String((req.data && req.data.idToken) || "");
  if (!idToken) throw new HttpsError("invalid-argument", "앱 로그인 정보가 없습니다.");
  let decoded;
  try { decoded = await appAdmin.auth().verifyIdToken(idToken); }
  catch (e) { throw new HttpsError("unauthenticated", "앱 로그인을 확인하지 못했습니다. 다시 로그인해 주세요."); }

  /* 앱 계정 역할: 본인 토큰으로 앱의 users 문서를 읽음 (앱 규칙상 본인 것은 읽기 가능) */
  const url = `https://firestore.googleapis.com/v1/projects/${APP_PROJECT}/databases/(default)/documents/users/${decoded.uid}`;
  const res = await fetch(url, { headers: { Authorization: "Bearer " + idToken } });
  if (!res.ok) throw new HttpsError("permission-denied", "앱 계정 정보를 읽지 못했습니다.");
  const f = (await res.json()).fields || {};
  const val = k => (f[k] && (f[k].stringValue ?? f[k].integerValue)) || "";
  const role = val("role");

  /* 원장님: 이 프로젝트에 앱 전용 원장 계정(같은 학원)을 맞춰 두고 그걸로 로그인 */
  if (role === "academy") {
    const academyId = val("academyId");
    if (!academyId) throw new HttpsError("failed-precondition", "학원 연결 정보가 없습니다.");
    const ac = await db.collection("academies").doc(academyId).get();
    if (!ac.exists || ac.data().revoked) throw new HttpsError("permission-denied", "사용할 수 없는 학원 계정입니다.");
    const aEmail = "app-" + decoded.uid.toLowerCase() + ACADEMY_DOMAIN;
    const aPw = oneTimePassword();
    let fanUid;
    try {
      const u = await admin.auth().getUserByEmail(aEmail);
      await admin.auth().updateUser(u.uid, { password: aPw, displayName: ac.data().name, disabled: false });
      fanUid = u.uid;
    } catch (e) {
      if (e.code !== "auth/user-not-found") throw new HttpsError("internal", "계정을 준비하지 못했습니다.");
      fanUid = (await admin.auth().createUser({ email: aEmail, password: aPw, displayName: ac.data().name })).uid;
    }
    /* pwChangedAt 을 채워 두어 앱에서는 비밀번호 변경 창이 뜨지 않음, viaApp 으로 앱용 계정 표시 */
    await db.collection("academyUsers").doc(fanUid).set({
      academyId, name: ac.data().name, email: aEmail, pwChangedAt: admin.firestore.FieldValue.serverTimestamp(), viaApp: true,
    });
    return { email: aEmail, password: aPw };
  }

  if (role !== "admin") throw new HttpsError("permission-denied", "앱 관리자·원장님 계정만 바로 들어갈 수 있습니다.");

  const email = "app-" + decoded.uid.toLowerCase() + APP_ADMIN_DOMAIN;
  const displayName = (val("username") + " " + val("title")).trim() || "AMC 앱 관리자";
  const password = oneTimePassword();
  try {
    const u = await admin.auth().getUserByEmail(email);
    await admin.auth().updateUser(u.uid, { password, displayName, disabled: false });
  } catch (e) {
    if (e.code !== "auth/user-not-found") throw new HttpsError("internal", "계정을 준비하지 못했습니다.");
    await admin.auth().createUser({ email, password, displayName });
  }
  return { email, password };
});

/* =========================================================
   원장님 학원 계정 → AMC 앱 원장 계정 열쇠
   이 프로젝트의 학원 계정으로 로그인한 상태에서만 부를 수 있음
   ========================================================= */
exports.appAcademyKey = onCall({ region: "asia-northeast3", timeoutSeconds: 30 }, async (req) => {
  const email = (req.auth && req.auth.token && req.auth.token.email) || "";
  if (!req.auth || !email.toLowerCase().endsWith(ACADEMY_DOMAIN)) {
    throw new HttpsError("permission-denied", "학원 계정으로 로그인해야 합니다.");
  }
  const link = await db.collection("academyUsers").doc(req.auth.uid).get();
  if (!link.exists) throw new HttpsError("permission-denied", "연결되지 않은 학원 계정입니다.");
  const academyId = link.data().academyId;
  const ac = await db.collection("academies").doc(academyId).get();
  if (!ac.exists || ac.data().revoked) throw new HttpsError("permission-denied", "사용할 수 없는 학원 계정입니다.");
  const key = await db.collection("appKeys").doc(academyId).get();
  if (!key.exists) throw new HttpsError("not-found", "이 학원은 아직 AMC 앱에 연결되지 않았습니다.");
  return { email: key.data().email, password: key.data().password, name: ac.data().name };
});
