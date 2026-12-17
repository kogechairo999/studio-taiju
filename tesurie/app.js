/* ============================================================
   tesurie app.js
   Firebase compat版SDK + Firestore + 匿名認証で動作する単一ページアプリ。
   文言は STR に集約（将来の多言語化で差し替え可能にするため）。
   プロモーションコード自体は、このサイトのどこにも保存しない。
   ============================================================ */

const firebaseConfig = {
  apiKey: "AIzaSyCvL41GyA_WCMrgKtTEYirA_-A6VeQ2UcA",
  authDomain: "tesurie.firebaseapp.com",
  projectId: "tesurie",
  storageBucket: "tesurie.firebasestorage.app",
  messagingSenderId: "1014033384938",
  appId: "1:1014033384938:web:7d867eda79ed993dc81e93"
};

/* 運営キー（画面を開くための合言葉。本当の権限はFirestoreルールの
   adminsコレクションで制御する。変更はREADME参照） */
const ADMIN_KEY = "tesurie-admin-2026";

const TEST_DAYS = 14;          // クローズドテストの期間
const DEFAULT_NEEDED = 12;     // 必要人数の初期値
const LISTING_TTL_DAYS = 30;   // 掲載の有効期限
const REPORT_HIDE_THRESHOLD = 3; // 通報がこの件数で自動一時非表示

const STR = {
  stepsTitle: "相互テストの正しい順番",
  orderConfirmLabel: "順番を確認しました（グループ参加 → 参加ページでテスター登録 → コード利用 → インストール）",
  codeSendConfirmLabel: "相手が参加ページで「テスターになる」まで完了したことを確認しました（確認できていない相手にはコードを送らないでください）",
  chatCodeWarn: "コードはここに書かないでください。相手への直接連絡で送ってください。",
  selfReport: "参加人数と進捗は、各開発者・参加者の自己申告をもとに表示しています。"
};

/* ---------- 初期化 ---------- */
firebase.initializeApp(firebaseConfig);
const auth = firebase.auth();
const db = firebase.firestore();
const TS = firebase.firestore.FieldValue.serverTimestamp;
const INCREMENT = firebase.firestore.FieldValue.increment;
const ARRAY_UNION = firebase.firestore.FieldValue.arrayUnion;

const state = {
  user: null,          // firebase user（匿名）
  profile: null,       // profiles/{uid}
  filter: "all",
  sort: "remaining",
  listings: [],        // 一覧キャッシュ
  currentListingId: null,
  myParticipations: {}, // listingId -> participation doc data(+id)
  detailUnsubs: []
};

/* ---------- 小物 ---------- */
function $(sel) { return document.querySelector(sel); }
function esc(s) {
  return String(s == null ? "" : s)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}
function toast(msg) {
  const t = document.createElement("div");
  t.className = "toast";
  t.textContent = msg;
  document.body.appendChild(t);
  setTimeout(() => t.remove(), 3200);
}
function dateOnly(d) {
  const x = new Date(d);
  x.setHours(0, 0, 0, 0);
  return x;
}
function todayOnly() { return dateOnly(new Date()); }
function daysBetween(a, b) { // b - a（日数、日単位）
  return Math.round((dateOnly(b) - dateOnly(a)) / 86400000);
}
function toDate(ts) {
  if (!ts) return null;
  if (ts.toDate) return ts.toDate();
  return new Date(ts);
}
function fmtDate(ts) {
  const d = toDate(ts);
  if (!d) return "―";
  return d.getFullYear() + "/" + (d.getMonth() + 1) + "/" + d.getDate();
}
function addDays(date, n) {
  const d = new Date(date);
  d.setDate(d.getDate() + n);
  return d;
}

/* 掲載の「あと何人」「あと何日」「期限切れ」を計算する */
function listingCalc(l) {
  const joined = l.participantCount || 0;
  const needed = l.needed || DEFAULT_NEEDED;
  const remainPeople = Math.max(0, needed - joined);
  let remainDays = TEST_DAYS;
  if (l.startDate) {
    const elapsed = daysBetween(l.startDate, todayOnly());
    remainDays = Math.max(0, TEST_DAYS - elapsed);
  }
  const expiresAt = toDate(l.expiresAt);
  const expired = expiresAt ? (new Date() > expiresAt) : false;
  const closed = l.status === "closed";
  const accepting = !expired && !closed && !l.hidden;
  return { joined, needed, remainPeople, remainDays, expired, closed, accepting };
}

/* ---------- 画面遷移 ---------- */
const VIEWS = ["home", "detail", "register", "post", "mypage", "admin", "terms", "privacy"];
function showView(name) {
  VIEWS.forEach(v => {
    const el = $("#view-" + v);
    if (el) el.classList.toggle("hidden", v !== name);
  });
  window.scrollTo(0, 0);
  if (name === "home") renderHome();
  if (name === "mypage") renderMypage();
}
document.addEventListener("click", (e) => {
  const nav = e.target.closest("[data-nav]");
  if (nav) {
    e.preventDefault();
    const target = nav.getAttribute("data-nav");
    if (target === "post" && !requireProfile()) return;
    showView(target);
  }
});
function requireProfile() {
  if (!state.user) { toast("接続中です。少し待ってからもう一度押してください"); return false; }
  if (!state.profile) {
    toast("先にプロフィール登録をお願いします");
    showView("register");
    return false;
  }
  return true;
}

/* ---------- 認証 ---------- */
auth.onAuthStateChanged(async (user) => {
  state.user = user;
  if (!user) {
    try { await auth.signInAnonymously(); } catch (e) { console.error(e); }
    return;
  }
  await loadMyProfile();
  await loadMyParticipations();
  renderHome();
});
async function loadMyProfile() {
  if (!state.user) return;
  const doc = await db.collection("profiles").doc(state.user.uid).get();
  state.profile = doc.exists ? doc.data() : null;
}
async function loadMyParticipations() {
  if (!state.user) return;
  const snap = await db.collection("participations")
    .where("participantUid", "==", state.user.uid).get();
  state.myParticipations = {};
  snap.forEach(d => {
    const p = Object.assign({ id: d.id }, d.data());
    if (p.status === "active") state.myParticipations[p.listingId] = p;
  });
}

/* ---------- 募集一覧 ---------- */
let homeUnsub = null;
function subscribeHome() {
  if (homeUnsub) return;
  homeUnsub = db.collection("listings").orderBy("createdAt", "desc")
    .onSnapshot((snap) => {
      state.listings = [];
      snap.forEach(d => state.listings.push(Object.assign({ id: d.id }, d.data())));
      if (!$("#view-home").classList.contains("hidden")) renderHome();
    }, (err) => console.error(err));
}
function renderHome() {
  subscribeHome();
  const box = $("#listing-list");
  if (!box) return;
  let items = state.listings.filter(l => !l.hidden);
  if (state.filter === "free") items = items.filter(l => !l.isPaid);
  if (state.filter === "paid") items = items.filter(l => l.isPaid);
  items = items.map(l => ({ l, c: listingCalc(l) }));
  if (state.sort === "remaining") items.sort((a, b) => a.c.remainPeople - b.c.remainPeople);
  if (state.sort === "days") items.sort((a, b) => a.c.remainDays - b.c.remainDays);
  if (state.sort === "new") items.sort((a, b) => (toDate(b.l.createdAt) || 0) - (toDate(a.l.createdAt) || 0));
  if (items.length === 0) {
    box.innerHTML = '<p class="note">まだ掲載がありません。最初の掲載をお待ちしています。</p>';
    return;
  }
  box.innerHTML = items.map(({ l, c }) => {
    const mine = state.myParticipations[l.id];
    return `
    <article class="listing-card" data-open="${esc(l.id)}">
      <p class="app-name">${esc(l.appName)}</p>
      <p class="owner">掲載者：${esc(l.ownerName || "")}${l.ownerCompletedCount ? ` ／ 完走実績 ${esc(l.ownerCompletedCount)} 件` : ""}</p>
      <div>
        <span class="badge ${l.isPaid ? "paid" : "free"}">${l.isPaid ? "有料（コード配布あり）" : "無料"}</span>
        ${c.accepting ? "" : '<span class="badge closed">受付終了</span>'}
        ${mine ? '<span class="badge joining">参加中</span>' : ""}
        ${mine && mine.mutual ? '<span class="badge mutual">相互参加</span>' : ""}
      </div>
      <div class="big-numbers">
        <div class="big-num"><span class="label">あと</span><span class="num">${c.remainPeople}</span><span class="unit">人</span></div>
        <div class="big-num"><span class="label">あと</span><span class="num">${c.remainDays}</span><span class="unit">日</span></div>
        <div class="big-num"><span class="label">参加中</span><span class="num">${c.joined}</span><span class="unit">人</span></div>
      </div>
      ${l.note ? `<p class="card-note">${esc(l.note)}</p>` : ""}
    </article>`;
  }).join("");
}
document.addEventListener("change", (e) => {
  if (e.target.id === "sort-select") { state.sort = e.target.value; renderHome(); }
});
document.addEventListener("click", (e) => {
  const chip = e.target.closest("#filter-chips .chip");
  if (chip) {
    state.filter = chip.getAttribute("data-filter");
    document.querySelectorAll("#filter-chips .chip").forEach(c => c.classList.toggle("active", c === chip));
    renderHome();
    return;
  }
  const card = e.target.closest("[data-open]");
  if (card) openDetail(card.getAttribute("data-open"));
});

/* ---------- 掲載詳細 ---------- */
function clearDetailUnsubs() {
  state.detailUnsubs.forEach(u => { try { u(); } catch (e) {} });
  state.detailUnsubs = [];
}
async function openDetail(listingId) {
  state.currentListingId = listingId;
  showView("detail");
  clearDetailUnsubs();
  const body = $("#detail-body");
  body.innerHTML = '<p class="loading">読み込み中…</p>';
  const ref = db.collection("listings").doc(listingId);
  const unsub = ref.onSnapshot((doc) => {
    if (!doc.exists) { body.innerHTML = '<p class="note">この掲載は削除されました。</p>'; return; }
    const l = Object.assign({ id: doc.id }, doc.data());
    renderDetailMain(l);
    loadDetailExtras(l);
  }, (err) => console.error(err));
  state.detailUnsubs.push(unsub);
}

function renderDetailMain(l) {
  const body = $("#detail-body");
  const c = listingCalc(l);
  const isOwner = state.user && l.ownerUid === state.user.uid;
  const myPart = state.myParticipations[l.id];
  const expiredNote = c.expired ? "掲載の有効期限（30日）が過ぎたため受付を終了しています。" : "";
  const closedNote = c.closed ? "掲載者が募集を終了しています。" : "";
  body.innerHTML = `
  <div class="detail-head">
    <h2 class="app-name">${esc(l.appName)}</h2>
    <p class="owner">掲載者：${esc(l.ownerName || "")}${l.ownerContact ? `（連絡先：${esc(l.ownerContact)}）` : ""}${l.ownerCompletedCount ? ` ／ 完走実績 ${esc(l.ownerCompletedCount)} 件` : ""}</p>
    <div>
      <span class="badge ${l.isPaid ? "paid" : "free"}">${l.isPaid ? "有料（コード配布あり）" : "無料"}</span>
      ${c.accepting ? "" : '<span class="badge closed">受付終了</span>'}
      ${myPart && myPart.mutual ? '<span class="badge mutual">相互参加中</span>' : ""}
    </div>
  </div>
  <div class="detail-big">
    <div class="big-num"><span class="label">あと</span><span class="num">${c.remainPeople}</span><span class="unit">人</span></div>
    <div class="big-num"><span class="label">あと</span><span class="num">${c.remainDays}</span><span class="unit">日</span></div>
    <div class="big-num"><span class="label">参加中</span><span class="num">${c.joined}</span><span class="unit">／${c.needed}人</span></div>
  </div>
  ${expiredNote || closedNote ? `<p class="note">${esc(expiredNote || closedNote)}</p>` : ""}
  <div class="detail-section">
    <h3>参加の手順</h3>
    <ol>
      <li>Googleグループに参加する${l.groupUrl ? `（<a href="${esc(l.groupUrl)}" target="_blank" rel="noopener">グループを開く</a>）` : ""}</li>
      <li>Playの参加ページで「テスターになる」を押す（<a href="${esc(l.playUrl)}" target="_blank" rel="noopener">参加ページを開く</a>）</li>
      <li>（有料アプリの場合）下のフォームで申し込み、掲載者から届いたプロモーションコードを使う</li>
      <li>アプリをインストールする</li>
      <li>14日間、入れたまま時々開き、下の「参加しました」から報告する</li>
    </ol>
    ${l.note ? `<p><strong>見てほしい点：</strong>${esc(l.note)}</p>` : ""}
    <p class="meta">テスト開始日：${esc(l.startDate || "―")} ／ 掲載日：${fmtDate(l.createdAt)} ／ 掲載の有効期限：${fmtDate(l.expiresAt)}</p>
    <div class="btn-row">
      ${!isOwner ? `<button type="button" class="btn small danger" id="report-listing-btn">この掲載を通報する</button>` : ""}
    </div>
  </div>
  <div id="detail-apply"></div>
  <div id="detail-participation"></div>
  <div id="detail-owner"></div>
  <div class="detail-section">
    <h3>連絡チャット</h3>
    <p class="chat-warn">${esc(STR.chatCodeWarn)}メールアドレス等の個人情報も書かないでください。金銭と引き換えの参加約束は禁止です。</p>
    <div id="chat-list" class="chat-list"><p class="loading">読み込み中…</p></div>
    <form id="chat-form" class="chat-form">
      <label>メンション（任意）
        <select id="chat-mention"><option value="">なし</option></select>
      </label>
      <textarea id="chat-body" rows="3" maxlength="1000" placeholder="連絡事項を書いてください" required></textarea>
      <button type="submit" class="btn primary">投稿する</button>
    </form>
  </div>`;
  bindDetailForms(l);
  subscribeChat(l);
}

async function loadDetailExtras(l) {
  renderApplyArea(l);
  renderParticipationArea(l);
  if (state.user && l.ownerUid === state.user.uid) renderOwnerPanel(l);
  else { const o = $("#detail-owner"); if (o) o.innerHTML = ""; }
  fillMentionOptions(l);
}

/* 申込フォーム（連絡先は掲載者だけが見られる） */
function renderApplyArea(l) {
  const box = $("#detail-apply");
  if (!box) return;
  const c = listingCalc(l);
  const isOwner = state.user && l.ownerUid === state.user.uid;
  if (isOwner) { box.innerHTML = ""; return; }
  if (!c.accepting) {
    box.innerHTML = `<div class="detail-section"><h3>申し込み</h3><p class="note">現在は受付を終了しています。</p></div>`;
    return;
  }
  box.innerHTML = `
  <div class="detail-section">
    <h3>申し込み（掲載者だけが見られます）</h3>
    <p class="note">ここに書いた連絡先は、この掲載の掲載者と運営だけが見ることができます。公開の場には表示されません。有料アプリのコードは、掲載者があなたの連絡先へ直接送ります（このサイトには保存されません）。</p>
    <form id="apply-form" class="form">
      <label>あなたの表示名（必須）
        <input type="text" id="af-name" required maxlength="50" value="${esc(state.profile ? state.profile.displayName : "")}">
      </label>
      <label>連絡先（必須：Xアカウント・メール等、掲載者へのみ表示）
        <input type="text" id="af-contact" required maxlength="100" placeholder="例：X @your_account ／ mail@example.com">
      </label>
      <label>メッセージ
        <textarea id="af-message" rows="3" maxlength="1000" placeholder="相互参加できます、等のひとこと"></textarea>
      </label>
      <label class="check">
        <input type="checkbox" id="af-order" required>
        <span>${esc(STR.orderConfirmLabel)}</span>
      </label>
      <button type="submit" class="btn primary">申し込む</button>
    </form>
  </div>`;
  $("#apply-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!requireProfile()) return;
    try {
      await db.collection("applications").add({
        listingId: l.id,
        listingOwnerUid: l.ownerUid,
        listingAppName: l.appName,
        applicantUid: state.user.uid,
        applicantName: $("#af-name").value.trim(),
        contact: $("#af-contact").value.trim(),
        message: $("#af-message").value.trim(),
        orderConfirmed: $("#af-order").checked,
        status: "pending",
        createdAt: TS()
      });
      toast("申し込みを送りました。掲載者からの連絡をお待ちください");
      e.target.reset();
    } catch (err) { console.error(err); toast("送信できませんでした。時間をおいて試してください"); }
  });
}

/* 参加報告と進捗 */
function renderParticipationArea(l) {
  const box = $("#detail-participation");
  if (!box) return;
  const isOwner = state.user && l.ownerUid === state.user.uid;
  const myPart = state.myParticipations[l.id];
  if (isOwner) { box.innerHTML = ""; return; }
  if (!myPart) {
    box.innerHTML = `
    <div class="detail-section">
      <h3>参加報告</h3>
      <p class="note">上の手順でインストールできたら、「参加しました」を押してください。進捗（開いた日）の共有はオン/オフを選べます。共有オンにすると、開いた日が掲載者だけに見えます。</p>
      <label class="check"><input type="checkbox" id="join-share" checked> 進捗（開いた日）を掲載者と共有する</label>
      <div class="btn-row"><button type="button" class="btn primary" id="join-btn">参加しました</button></div>
    </div>`;
    $("#join-btn").addEventListener("click", () => joinListing(l));
    return;
  }
  const joined = myPart.joinedDate;
  const elapsed = daysBetween(joined, todayOnly());
  const dayNum = elapsed + 1;
  const remain = Math.max(0, TEST_DAYS - elapsed);
  const reported = (myPart.reportedDates || []).length;
  const todayStr = todayOnly().toISOString().slice(0, 10);
  const reportedToday = (myPart.reportedDates || []).includes(todayStr);
  box.innerHTML = `
  <div class="detail-section">
    <h3>参加中（${esc(dayNum)}日目／あと${esc(remain)}日）</h3>
    <p class="meta">参加日：${esc(joined)} ／ 開いた日の報告：${esc(reported)}日分 ${myPart.mutual ? '／ <span class="badge mutual">相互参加</span>' : ""}</p>
    <label class="check"><input type="checkbox" id="share-toggle" ${myPart.shareProgress ? "checked" : ""}> 進捗（開いた日）を掲載者と共有する</label>
    <div class="btn-row">
      <button type="button" class="btn primary" id="report-today-btn" ${reportedToday ? "disabled" : ""}>${reportedToday ? "今日は報告済みです" : "今日開いたことを報告する"}</button>
      <button type="button" class="btn danger" id="cancel-join-btn">参加を取り消す</button>
    </div>
  </div>`;
  $("#share-toggle").addEventListener("change", async (e) => {
    await db.collection("participations").doc(myPart.id).update({ shareProgress: e.target.checked });
    myPart.shareProgress = e.target.checked;
    toast("共有設定を変更しました");
  });
  const rt = $("#report-today-btn");
  if (rt) rt.addEventListener("click", () => reportToday(l, myPart));
  $("#cancel-join-btn").addEventListener("click", () => cancelJoin(l, myPart));
}

async function joinListing(l) {
  if (!requireProfile()) return;
  const share = $("#join-share") ? $("#join-share").checked : true;
  const todayStr = todayOnly().toISOString().slice(0, 10);
  try {
    const ref = await db.collection("participations").add({
      listingId: l.id,
      listingOwnerUid: l.ownerUid,
      listingAppName: l.appName,
      participantUid: state.user.uid,
      participantName: state.profile.displayName,
      shareProgress: share,
      joinedDate: todayStr,
      reportedDates: [],
      status: "active",
      mutual: false,
      counted: false,
      createdAt: TS()
    });
    await db.collection("listings").doc(l.id).update({ participantCount: INCREMENT(1) });
    state.myParticipations[l.id] = {
      id: ref.id, listingId: l.id, listingOwnerUid: l.ownerUid,
      participantUid: state.user.uid, participantName: state.profile.displayName,
      shareProgress: share, joinedDate: todayStr, reportedDates: [], status: "active", mutual: false
    };
    // 相互参加の判定：掲載者が、私の掲載に参加しているか
    await checkMutual(l, ref.id);
    toast("参加を報告しました。14日間よろしくお願いします");
    renderParticipationArea(l);
  } catch (err) { console.error(err); toast("参加報告できませんでした"); }
}
async function checkMutual(l, myPartId) {
  try {
    const snap = await db.collection("participations")
      .where("participantUid", "==", l.ownerUid)
      .where("status", "==", "active").get();
    let mutualDoc = null;
    snap.forEach(d => {
      const p = d.data();
      if (p.listingOwnerUid === state.user.uid) mutualDoc = { id: d.id };
    });
    if (mutualDoc) {
      await db.collection("participations").doc(myPartId).update({ mutual: true });
      await db.collection("participations").doc(mutualDoc.id).update({ mutual: true });
      if (state.myParticipations[l.id]) state.myParticipations[l.id].mutual = true;
    }
  } catch (e) { console.error(e); }
}
async function reportToday(l, part) {
  const todayStr = todayOnly().toISOString().slice(0, 10);
  try {
    await db.collection("participations").doc(part.id).update({
      reportedDates: ARRAY_UNION(todayStr),
      lastReportDate: todayStr
    });
    part.reportedDates = (part.reportedDates || []).concat([todayStr]);
    // 14日以上経過していたら完走として数える（1回だけ）
    const elapsed = daysBetween(part.joinedDate, todayOnly());
    if (elapsed >= TEST_DAYS - 1 && !part.counted) {
      await db.collection("participations").doc(part.id).update({ counted: true, status: "completed" });
      await db.collection("profiles").doc(state.user.uid).update({ completedCount: INCREMENT(1) });
      part.counted = true;
      toast("14日間の完走、おつかれさまでした！完走実績に数えました");
    } else {
      toast("今日の分を報告しました");
    }
    renderParticipationArea(l);
  } catch (err) { console.error(err); toast("報告できませんでした"); }
}
async function cancelJoin(l, part) {
  if (!confirm("参加を取り消しますか？「あと何人」の数が戻ります。")) return;
  try {
    await db.collection("participations").doc(part.id).update({ status: "cancelled" });
    await db.collection("listings").doc(l.id).update({ participantCount: INCREMENT(-1) });
    delete state.myParticipations[l.id];
    toast("参加を取り消しました");
    renderParticipationArea(l);
  } catch (err) { console.error(err); toast("取り消せませんでした"); }
}

/* 掲載者の画面：申込一覧と参加者の進捗 */
async function renderOwnerPanel(l) {
  const box = $("#detail-owner");
  if (!box) return;
  box.innerHTML = `
  <div class="detail-section">
    <h3>掲載者の管理</h3>
    <div class="btn-row">
      <button type="button" class="btn small" id="owner-renew">有効期限を30日更新する</button>
      ${l.status === "closed"
        ? '<button type="button" class="btn small" id="owner-reopen">募集を再開する</button>'
        : '<button type="button" class="btn small" id="owner-close">募集を終了する</button>'}
      <button type="button" class="btn small danger" id="owner-delete">掲載を削除する</button>
    </div>
    <h3>申込一覧</h3>
    <div id="owner-apps"><p class="loading">読み込み中…</p></div>
    <h3>参加者の進捗（共有オンの人だけ日数が見えます）</h3>
    <div id="owner-parts"><p class="loading">読み込み中…</p></div>
  </div>`;
  $("#owner-renew").addEventListener("click", async () => {
    await db.collection("listings").doc(l.id).update({
      expiresAt: addDays(new Date(), LISTING_TTL_DAYS), updatedAt: TS()
    });
    toast("有効期限を更新しました");
  });
  const closeBtn = $("#owner-close");
  if (closeBtn) closeBtn.addEventListener("click", async () => {
    await db.collection("listings").doc(l.id).update({ status: "closed", updatedAt: TS() });
    toast("募集を終了しました");
  });
  const reopenBtn = $("#owner-reopen");
  if (reopenBtn) reopenBtn.addEventListener("click", async () => {
    await db.collection("listings").doc(l.id).update({
      status: "open", expiresAt: addDays(new Date(), LISTING_TTL_DAYS), updatedAt: TS()
    });
    toast("募集を再開しました");
  });
  $("#owner-delete").addEventListener("click", async () => {
    if (!confirm("この掲載を削除しますか？元に戻せません。")) return;
    await db.collection("listings").doc(l.id).delete();
    toast("掲載を削除しました");
    showView("home");
  });

  // 申込一覧（未返信の経過日数を表示）
  const appsSnap = await db.collection("applications")
    .where("listingId", "==", l.id).get();
  const apps = [];
  appsSnap.forEach(d => apps.push(Object.assign({ id: d.id }, d.data())));
  apps.sort((a, b) => (toDate(a.createdAt) || 0) - (toDate(b.createdAt) || 0));
  const appsBox = $("#owner-apps");
  if (appsBox) {
    if (apps.length === 0) appsBox.innerHTML = '<p class="note">まだ申込はありません。</p>';
    else appsBox.innerHTML = '<div class="item-list">' + apps.map(a => {
      const waitDays = a.createdAt ? daysBetween(toDate(a.createdAt), new Date()) : 0;
      const pending = a.status !== "replied";
      return `
      <div class="item">
        <p><strong>${esc(a.applicantName)}</strong>
          ${pending ? `<span class="badge ${waitDays >= 3 ? "alert" : "joining"}">未返信（${esc(waitDays)}日経過）</span>` : '<span class="badge free">返信済み</span>'}
          ${a.codeSent ? '<span class="badge free">コード送付済み</span>' : ""}</p>
        <p class="contact">連絡先：${esc(a.contact)}</p>
        ${a.message ? `<p>${esc(a.message)}</p>` : ""}
        <p class="meta">申込日：${fmtDate(a.createdAt)} ／ 手順の確認チェック：${a.orderConfirmed ? "済み" : "なし"}</p>
        ${pending ? `
        <label class="check"><input type="checkbox" id="codesend-check-${esc(a.id)}"> ${esc(STR.codeSendConfirmLabel)}</label>
        <div class="btn-row">
          <button type="button" class="btn small primary" data-reply="${esc(a.id)}">確認して返信済みにする（コード送付）</button>
          <button type="button" class="btn small" data-reply-nocode="${esc(a.id)}">返信済みにする（コード以外）</button>
        </div>` : ""}
      </div>`;
    }).join("") + "</div>";
    appsBox.querySelectorAll("[data-reply]").forEach(btn => {
      btn.addEventListener("click", async () => {
        const id = btn.getAttribute("data-reply");
        const chk = $("#codesend-check-" + id);
        if (!chk || !chk.checked) { toast("先に確認チェックを入れてください"); return; }
        await db.collection("applications").doc(id).update({ status: "replied", codeSent: true, repliedAt: TS() });
        toast("返信済みにしました");
        renderOwnerPanel(l);
      });
    });
    appsBox.querySelectorAll("[data-reply-nocode]").forEach(btn => {
      btn.addEventListener("click", async () => {
        const id = btn.getAttribute("data-reply-nocode");
        await db.collection("applications").doc(id).update({ status: "replied", repliedAt: TS() });
        toast("返信済みにしました");
        renderOwnerPanel(l);
      });
    });
  }

  // 参加者の進捗
  const partsSnap = await db.collection("participations")
    .where("listingId", "==", l.id).where("status", "in", ["active", "completed"]).get();
  const parts = [];
  partsSnap.forEach(d => parts.push(Object.assign({ id: d.id }, d.data())));
  const partsBox = $("#owner-parts");
  if (partsBox) {
    if (parts.length === 0) partsBox.innerHTML = '<p class="note">まだ参加報告はありません。</p>';
    else partsBox.innerHTML = '<div class="item-list">' + parts.map(p => {
      const dayNum = daysBetween(p.joinedDate, todayOnly()) + 1;
      const detail = p.shareProgress
        ? `開いた日：${(p.reportedDates || []).join("、") || "まだなし"}`
        : "進捗の共有オフ（日数は見えません）";
      const stale = p.shareProgress && p.lastReportDate
        ? daysBetween(p.lastReportDate, todayOnly()) : null;
      return `
      <div class="item">
        <p><strong>${esc(p.participantName)}</strong> ${p.mutual ? '<span class="badge mutual">相互参加</span>' : ""}
          <span class="meta">${esc(dayNum)}日目 ／ ${esc(p.status === "completed" ? "完走" : "参加中")}</span>
          ${stale !== null && stale >= 3 && p.status === "active" ? `<span class="badge alert">報告が${esc(stale)}日ありません</span>` : ""}</p>
        <p class="meta">${esc(detail)}</p>
      </div>`;
    }).join("") + "</div>";
  }
}

/* ---------- 連絡チャット ---------- */
function subscribeChat(l) {
  const unsub = db.collection("messages")
    .where("listingId", "==", l.id).orderBy("createdAt", "asc").limit(200)
    .onSnapshot((snap) => {
      const box = $("#chat-list");
      if (!box) return;
      const msgs = [];
      snap.forEach(d => msgs.push(Object.assign({ id: d.id }, d.data())));
      if (msgs.length === 0) { box.innerHTML = '<p class="note">まだ投稿はありません。</p>'; return; }
      box.innerHTML = msgs.map(m => {
        if (m.hidden) return `<div class="chat-msg"><p class="hidden-content">この投稿は通報により確認中です。</p></div>`;
        const mentionHtml = (m.mentions && m.mentions.length)
          ? `<span class="mention">@${esc(m.mentions.join(" @"))}</span> ` : "";
        return `
        <div class="chat-msg">
          <p class="meta">${esc(m.authorName)} ／ ${fmtDate(m.createdAt)}</p>
          <p class="body">${mentionHtml}${esc(m.body)}</p>
          ${state.user && m.authorUid !== state.user.uid ? `<button type="button" class="btn small danger" data-report-msg="${esc(m.id)}">通報</button>` : ""}
        </div>`;
      }).join("");
      box.scrollTop = box.scrollHeight;
    }, (err) => console.error(err));
  state.detailUnsubs.push(unsub);
}
async function fillMentionOptions(l) {
  const sel = $("#chat-mention");
  if (!sel) return;
  const names = new Set();
  if (l.ownerName) names.add(l.ownerName);
  try {
    const snap = await db.collection("participations")
      .where("listingId", "==", l.id).where("status", "==", "active").get();
    snap.forEach(d => names.add(d.data().participantName));
  } catch (e) { console.error(e); }
  if (state.profile) names.delete(state.profile.displayName);
  sel.innerHTML = '<option value="">なし</option>' +
    Array.from(names).map(n => `<option value="${esc(n)}">@${esc(n)}</option>`).join("");
}
const EMAIL_RE = /[\w.+-]+@[\w-]+\.[\w.]+/;
const CODE_RE = /\b[A-Za-z0-9]{20,}\b/;
function bindDetailForms(l) {
  const reportBtn = $("#report-listing-btn");
  if (reportBtn) reportBtn.addEventListener("click", () => reportTarget("listing", l.id, l.id));
  const chatForm = $("#chat-form");
  if (chatForm) chatForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!requireProfile()) return;
    const body = $("#chat-body").value.trim();
    if (!body) return;
    if (EMAIL_RE.test(body)) {
      if (!confirm("メールアドレスらしい文字列が含まれています。連絡先は公開の場に書かないでください。それでも投稿しますか？")) return;
    }
    if (CODE_RE.test(body)) {
      if (!confirm("プロモーションコードらしい長い英数字が含まれています。コードはここに書かず、相手への直接連絡で送ってください。それでも投稿しますか？")) return;
    }
    const mention = $("#chat-mention").value;
    try {
      await db.collection("messages").add({
        listingId: l.id,
        authorUid: state.user.uid,
        authorName: state.profile.displayName,
        body: body,
        mentions: mention ? [mention] : [],
        hidden: false,
        reportCount: 0,
        createdAt: TS()
      });
      $("#chat-body").value = "";
    } catch (err) { console.error(err); toast("投稿できませんでした"); }
  });
  const chatList = $("#chat-list");
  if (chatList) chatList.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-report-msg]");
    if (btn) reportTarget("message", btn.getAttribute("data-report-msg"), l.id);
  });
}

/* ---------- 通報（3件で自動一時非表示） ---------- */
async function reportTarget(targetType, targetId, listingId) {
  if (!requireProfile()) return;
  const reason = prompt("通報の理由を書いてください（スパム、誹謗中傷、なりすまし、金銭の要求など）");
  if (reason === null) return;
  const reportId = targetType + "_" + targetId + "_" + state.user.uid;
  try {
    const ref = db.collection("reports").doc(reportId);
    const existing = await ref.get();
    if (existing.exists) { toast("この対象はすでに通報済みです"); return; }
    await ref.set({
      targetType, targetId, listingId: listingId || "",
      reporterUid: state.user.uid,
      reporterName: state.profile.displayName,
      reason: reason || "",
      createdAt: TS()
    });
    const coll = targetType === "listing" ? "listings" : "messages";
    const targetRef = db.collection(coll).doc(targetId);
    await targetRef.update({ reportCount: INCREMENT(1) });
    const snap = await targetRef.get();
    if (snap.exists && (snap.data().reportCount || 0) >= REPORT_HIDE_THRESHOLD && !snap.data().hidden) {
      await targetRef.update({ hidden: true });
      toast("通報しました。通報が3件に達したため、運営の確認まで一時的に非表示にしました");
    } else {
      toast("通報しました。運営が確認します");
    }
  } catch (err) { console.error(err); toast("通報できませんでした"); }
}

/* ---------- プロフィール登録・編集 ---------- */
$("#profile-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!state.user) { toast("接続中です。少し待ってから試してください"); return; }
  if (!$("#pf-agree").checked) { toast("利用規約とプライバシーポリシーへの同意が必要です"); return; }
  const data = {
    displayName: $("#pf-name").value.trim(),
    contact: $("#pf-contact").value.trim(),
    bio: $("#pf-bio").value.trim(),
    agreedToTerms: true,
    termsAgreedAt: TS(),
    updatedAt: TS()
  };
  if (!state.profile) data.completedCount = 0;
  if (!state.profile) data.createdAt = TS();
  try {
    await db.collection("profiles").doc(state.user.uid).set(data, { merge: true });
    await loadMyProfile();
    toast("プロフィールを保存しました");
    showView("mypage");
  } catch (err) { console.error(err); toast("保存できませんでした"); }
});
function fillProfileForm() {
  if (!state.profile) return;
  $("#register-title").textContent = "プロフィールを編集する";
  $("#pf-name").value = state.profile.displayName || "";
  $("#pf-contact").value = state.profile.contact || "";
  $("#pf-bio").value = state.profile.bio || "";
  if (state.profile.agreedToTerms) $("#pf-agree").checked = true;
}
document.addEventListener("click", (e) => {
  if (e.target.closest('[data-nav="register"]')) setTimeout(fillProfileForm, 0);
});

/* ---------- 掲載フォーム ---------- */
$("#listing-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!requireProfile()) return;
  const playUrl = $("#lf-playurl").value.trim();
  if (!playUrl.startsWith("https://play.google.com/apps/testing/")) {
    toast("Play参加ページURLは https://play.google.com/apps/testing/ で始まるものだけ受け付けます");
    return;
  }
  const startDate = $("#lf-startdate").value;
  if (!startDate) { toast("テスト開始日を入れてください"); return; }
  try {
    await db.collection("listings").add({
      ownerUid: state.user.uid,
      ownerName: state.profile.displayName,
      ownerContact: state.profile.contact || "",
      ownerCompletedCount: state.profile.completedCount || 0,
      appName: $("#lf-appname").value.trim(),
      playUrl: playUrl,
      groupUrl: $("#lf-groupurl").value.trim(),
      isPaid: $("#lf-paid").value === "paid",
      needed: parseInt($("#lf-needed").value, 10) || DEFAULT_NEEDED,
      startDate: startDate,
      note: $("#lf-note").value.trim(),
      participantCount: 0,
      status: "open",
      hidden: false,
      reportCount: 0,
      createdAt: TS(),
      updatedAt: TS(),
      expiresAt: addDays(new Date(), LISTING_TTL_DAYS)
    });
    toast("掲載しました。有効期限は30日です");
    e.target.reset();
    $("#lf-needed").value = DEFAULT_NEEDED;
    showView("home");
  } catch (err) { console.error(err); toast("掲載できませんでした"); }
});

/* ---------- マイページ ---------- */
async function renderMypage() {
  const box = $("#mypage-body");
  if (!state.user) { box.innerHTML = '<p class="note">接続中です…</p>'; return; }
  if (!state.profile) {
    box.innerHTML = '<p class="note">プロフィール登録がまだです。下のボタンから登録してください。</p>';
    return;
  }
  const uid = state.user.uid;
  const p = state.profile;
  let html = `
    <div class="detail-section">
      <h3>${esc(p.displayName)}</h3>
      <p class="meta">連絡先：${esc(p.contact || "―")} ／ 完走実績：${esc(p.completedCount || 0)} 件</p>
      ${p.bio ? `<p>${esc(p.bio)}</p>` : ""}
    </div>`;

  // 知らせ（メンション）
  try {
    const mSnap = await db.collection("messages")
      .where("mentions", "array-contains", p.displayName)
      .orderBy("createdAt", "desc").limit(10).get();
    const msgs = [];
    mSnap.forEach(d => msgs.push(d.data()));
    const fresh = msgs.filter(m => !m.hidden);
    if (fresh.length) {
      html += `<div class="reminder">あなた宛てのメンションが ${fresh.length} 件あります（チャットの新着）。各掲載の詳細ページで確認してください。</div>`;
    }
  } catch (e) { console.error(e); }

  // 参加中の知らせ（7日目・終了前日・報告の滞り）
  const parts = Object.values(state.myParticipations);
  const reminders = [];
  parts.forEach(pt => {
    const elapsed = daysBetween(pt.joinedDate, todayOnly());
    const dayNum = elapsed + 1;
    const remain = TEST_DAYS - elapsed;
    if (dayNum === 7) reminders.push({ strong: false, text: `「${pt.listingAppName || "参加中のテスト"}」は中日（7日目）です。あと${remain}日、入れたまま時々開いてください。` });
    if (remain === 1) reminders.push({ strong: false, text: `「${pt.listingAppName || "参加中のテスト"}」は明日で14日が終わります。最後まで入れておいてください。` });
    const last = pt.reportedDates && pt.reportedDates.length
      ? pt.reportedDates.slice().sort().pop() : pt.joinedDate;
    const staleDays = daysBetween(last, todayOnly());
    if (staleDays >= 3 && remain > 0) reminders.push({ strong: true, text: `「${pt.listingAppName || "参加中のテスト"}」の開いた日の報告が${staleDays}日ありません。アプリを開いて、詳細ページから報告してください。` });
  });
  if (reminders.length) {
    html += reminders.map(r => `<div class="reminder${r.strong ? " strong" : ""}">${esc(r.text)}</div>`).join("");
  }

  // 参加中リスト
  html += `<h3>参加中のテスト</h3>`;
  if (parts.length === 0) html += '<p class="note">参加中のテストはありません。</p>';
  else {
    html += '<div class="item-list">' + parts.map(pt => {
      const remain = Math.max(0, TEST_DAYS - daysBetween(pt.joinedDate, todayOnly()));
      return `
      <div class="item">
        <p><strong>${esc(pt.listingAppName || "")}</strong> ${pt.mutual ? '<span class="badge mutual">相互参加</span>' : ""}
        <span class="meta">あと ${esc(remain)} 日 ／ 参加日：${esc(pt.joinedDate)}</span></p>
        <div class="btn-row"><button type="button" class="btn small" data-open="${esc(pt.listingId)}">詳細を開いて報告する</button></div>
      </div>`;
    }).join("") + "</div>";
  }

  // 自分の掲載（未返信バッジ付き）
  const myListingsSnap = await db.collection("listings").where("ownerUid", "==", uid).get();
  const myListings = [];
  myListingsSnap.forEach(d => myListings.push(Object.assign({ id: d.id }, d.data())));
  html += `<h3>自分の掲載</h3>`;
  if (myListings.length === 0) html += '<p class="note">掲載はまだありません。</p>';
  else {
    const pendingCounts = {};
    const pendSnap = await db.collection("applications")
      .where("listingOwnerUid", "==", uid).where("status", "==", "pending").get();
    pendSnap.forEach(d => {
      const lid = d.data().listingId;
      pendingCounts[lid] = (pendingCounts[lid] || 0) + 1;
    });
    html += '<div class="item-list">' + myListings.map(l => {
      const c = listingCalc(l);
      const pend = pendingCounts[l.id] || 0;
      return `
      <div class="item">
        <p><strong>${esc(l.appName)}</strong>
          ${c.accepting ? "" : '<span class="badge closed">受付終了</span>'}
          ${l.hidden ? '<span class="badge alert">通報により確認中（非表示）</span>' : ""}
          ${pend ? `<span class="badge alert">未返信の申込 ${esc(pend)} 件</span>` : ""}</p>
        <p class="meta">あと ${esc(c.remainPeople)} 人 ／ あと ${esc(c.remainDays)} 日 ／ 有効期限：${fmtDate(l.expiresAt)}</p>
        <div class="btn-row"><button type="button" class="btn small" data-open="${esc(l.id)}">管理画面を開く</button></div>
      </div>`;
    }).join("") + "</div>";
  }

  // 自分の申込
  const myAppsSnap = await db.collection("applications").where("applicantUid", "==", uid).get();
  const myApps = [];
  myAppsSnap.forEach(d => myApps.push(Object.assign({ id: d.id }, d.data())));
  html += `<h3>自分の申込</h3>`;
  if (myApps.length === 0) html += '<p class="note">申込はまだありません。</p>';
  else {
    html += '<div class="item-list">' + myApps.map(a => `
      <div class="item">
        <p><strong>${esc(a.listingAppName || "")}</strong>
          ${a.status === "replied" ? '<span class="badge free">返信済み</span>' : '<span class="badge joining">返信待ち</span>'}
          ${a.codeSent ? '<span class="badge free">コード送付済み</span>' : ""}</p>
        <p class="meta">申込日：${fmtDate(a.createdAt)}</p>
        <div class="btn-row"><button type="button" class="btn small" data-open="${esc(a.listingId)}">掲載を開く</button></div>
      </div>`).join("") + "</div>";
  }

  box.innerHTML = html;
}

/* ---------- 運営ビュー ---------- */
$("#admin-open-btn").addEventListener("click", () => {
  showView("admin");
  const note = $("#admin-uid-note");
  if (state.user) {
    note.textContent = "あなたのID（uid）：" + state.user.uid +
      " ― 運営権限はFirestoreの admins コレクションにこのIDが登録されている場合に有効になります（README参照）。";
  }
});
$("#admin-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  if ($("#admin-key").value !== ADMIN_KEY) { toast("運営キーが違います"); return; }
  sessionStorage.setItem("tesurie-admin", "1");
  $("#admin-gate").classList.add("hidden");
  $("#admin-body").classList.remove("hidden");
  await loadAdmin();
});
async function loadAdmin() {
  try {
    const [listingsSnap, appsSnap, reportsSnap, msgsSnap] = await Promise.all([
      db.collection("listings").get(),
      db.collection("applications").get(),
      db.collection("reports").orderBy("createdAt", "desc").get(),
      db.collection("messages").orderBy("createdAt", "desc").limit(200).get()
    ]);
    const listings = [];
    listingsSnap.forEach(d => listings.push(Object.assign({ id: d.id }, d.data())));
    const byId = {};
    listings.forEach(l => { byId[l.id] = l; });

    const reports = [];
    reportsSnap.forEach(d => reports.push(Object.assign({ id: d.id }, d.data())));
    $("#admin-reports").innerHTML = reports.length === 0
      ? '<p class="note">通報はありません。</p>'
      : '<div class="admin-scroll"><table class="admin-table"><tr><th>日時</th><th>対象</th><th>通報者</th><th>理由</th></tr>' +
        reports.map(r => `<tr><td>${fmtDate(r.createdAt)}</td><td>${esc(r.targetType)} / ${esc(r.targetId)}</td><td>${esc(r.reporterName)}</td><td>${esc(r.reason)}</td></tr>`).join("") +
        "</table></div>";

    $("#admin-listings").innerHTML = listings.length === 0
      ? '<p class="note">掲載はありません。</p>'
      : '<div class="admin-scroll"><table class="admin-table"><tr><th>アプリ</th><th>掲載者</th><th>状態</th><th>通報</th><th>期限</th><th>操作</th></tr>' +
        listings.map(l => {
          const c = listingCalc(l);
          return `<tr>
            <td>${esc(l.appName)}</td><td>${esc(l.ownerName)}</td>
            <td>${l.hidden ? "非表示（確認中）" : (c.accepting ? "募集中" : "受付終了")}</td>
            <td>${esc(l.reportCount || 0)}</td><td>${fmtDate(l.expiresAt)}</td>
            <td>
              <button type="button" class="btn small" data-admin-toggle-listing="${esc(l.id)}" data-hidden="${l.hidden ? "1" : ""}">${l.hidden ? "表示に戻す" : "非表示"}</button>
              <button type="button" class="btn small danger" data-admin-delete-listing="${esc(l.id)}">削除</button>
            </td></tr>`;
        }).join("") + "</table></div>";

    const apps = [];
    appsSnap.forEach(d => apps.push(Object.assign({ id: d.id }, d.data())));
    apps.sort((a, b) => (toDate(a.createdAt) || 0) - (toDate(b.createdAt) || 0));
    $("#admin-applications").innerHTML = apps.length === 0
      ? '<p class="note">申込はありません。</p>'
      : '<div class="admin-scroll"><table class="admin-table"><tr><th>申込日</th><th>アプリ</th><th>申込者</th><th>連絡先</th><th>状態</th><th>経過</th></tr>' +
        apps.map(a => {
          const waitDays = a.createdAt ? daysBetween(toDate(a.createdAt), new Date()) : 0;
          return `<tr><td>${fmtDate(a.createdAt)}</td><td>${esc(a.listingAppName || (byId[a.listingId] || {}).appName || "")}</td><td>${esc(a.applicantName)}</td><td>${esc(a.contact)}</td><td>${a.status === "replied" ? "返信済み" : "未返信"}</td><td>${a.status === "replied" ? "―" : esc(waitDays) + "日"}</td></tr>`;
        }).join("") + "</table></div>";

    const msgs = [];
    msgsSnap.forEach(d => msgs.push(Object.assign({ id: d.id }, d.data())));
    $("#admin-messages").innerHTML = msgs.length === 0
      ? '<p class="note">投稿はありません。</p>'
      : '<div class="admin-scroll"><table class="admin-table"><tr><th>日時</th><th>投稿者</th><th>本文</th><th>通報</th><th>操作</th></tr>' +
        msgs.map(m => `<tr><td>${fmtDate(m.createdAt)}</td><td>${esc(m.authorName)}</td><td>${m.hidden ? "（非表示中）" : esc(m.body)}</td><td>${esc(m.reportCount || 0)}</td>
          <td>
            <button type="button" class="btn small" data-admin-toggle-msg="${esc(m.id)}" data-hidden="${m.hidden ? "1" : ""}">${m.hidden ? "表示に戻す" : "非表示"}</button>
            <button type="button" class="btn small danger" data-admin-delete-msg="${esc(m.id)}">削除</button>
          </td></tr>`).join("") + "</table></div>";
  } catch (err) {
    console.error(err);
    toast("運営データを読めませんでした。adminsコレクションへの登録を確認してください");
  }
}
document.addEventListener("click", async (e) => {
  const tl = e.target.closest("[data-admin-toggle-listing]");
  if (tl) {
    await db.collection("listings").doc(tl.getAttribute("data-admin-toggle-listing"))
      .update({ hidden: !tl.getAttribute("data-hidden") });
    loadAdmin();
    return;
  }
  const dl = e.target.closest("[data-admin-delete-listing]");
  if (dl) {
    if (!confirm("この掲載を削除しますか？")) return;
    await db.collection("listings").doc(dl.getAttribute("data-admin-delete-listing")).delete();
    loadAdmin();
    return;
  }
  const tm = e.target.closest("[data-admin-toggle-msg]");
  if (tm) {
    await db.collection("messages").doc(tm.getAttribute("data-admin-toggle-msg"))
      .update({ hidden: !tm.getAttribute("data-hidden") });
    loadAdmin();
    return;
  }
  const dm = e.target.closest("[data-admin-delete-msg]");
  if (dm) {
    if (!confirm("この投稿を削除しますか？")) return;
    await db.collection("messages").doc(dm.getAttribute("data-admin-delete-msg")).delete();
    loadAdmin();
  }
});
$("#admin-reload").addEventListener("click", loadAdmin);
$("#admin-export").addEventListener("click", async () => {
  try {
    const dump = {};
    for (const coll of ["profiles", "listings", "applications", "participations", "messages", "reports"]) {
      const snap = await db.collection(coll).get();
      dump[coll] = [];
      snap.forEach(d => {
        const data = d.data();
        Object.keys(data).forEach(k => {
          if (data[k] && typeof data[k].toDate === "function") data[k] = data[k].toDate().toISOString();
        });
        dump[coll].push(Object.assign({ id: d.id }, data));
      });
    }
    const blob = new Blob([JSON.stringify(dump, null, 2)], { type: "application/json" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = "tesurie-backup-" + new Date().toISOString().slice(0, 10) + ".json";
    a.click();
    URL.revokeObjectURL(a.href);
    toast("バックアップを書き出しました");
  } catch (err) { console.error(err); toast("書き出しできませんでした"); }
});

/* ---------- 起動 ---------- */
showView("home");
