/* app.js — Albero Genealogico
 * Dati: Firestore (sync real-time) — lettura libera, scrittura riservata (login Google)
 * Viewport (zoom/pan): localStorage per-dispositivo
 */
(function () {
  "use strict";

  // ============================================================ STATO
  // Aggiungendo ?db=test all'URL (es. http://localhost:8000/?db=test) si lavora su un
  // documento Firestore separato (trees/test) invece che su quello vero (trees/main):
  // utile per testare senza rischiare i dati reali. Un banner in alto lo ricorda sempre.
  const TREE_DOC_ID = new URLSearchParams(location.search).get("db") === "test" ? "test" : "main";
  // Metti true quando Firebase Storage è attivo (piano Blaze) e le regole storage.rules
  // sono pubblicate: solo allora il caricamento delle foto può funzionare.
  const PHOTOS_ENABLED = false;
  const VIEW_KEY = "albero-view-v1";
  let state = { persons: [], families: [] };
  let seq = 1;
  const view = { scale: 1, x: 40, y: 40 };
  let editingId = null;
  let detailId = null; // persona attualmente aperta nella scheda di sola lettura (per evidenziarla)
  let unsubscribeSnapshot = null;
  let saveTimer = null;
  let tempPhoto = null;
  let historyLog = []; // cronologia modifiche (specchiata su Firestore nel documento principale)
  let sessionChanged = false; // c'è almeno una modifica non ancora annullabile in questa sessione
  let lastKnownRev = 0; // ultima versione del documento vista da questo dispositivo (rilevamento conflitti)

  const CARD_W = 160, CARD_H = 72;
  const H_GAP = 42, COUPLE_GAP = 26, V_GAP = 176, TREE_GAP = 80;
  const SETTLE_ITERS = 0; // rifinitura: la riserva ricorsiva è già pulita

  // ============================================================ UTIL
  const $ = (sel) => document.querySelector(sel);
  const cardsEl = $("#cards");
  const linksEl = $("#links");
  const worldEl = $("#world");
  const viewportEl = $("#viewport");

  function newId(prefix) {
    let id;
    do { id = prefix + seq++; } while (findPerson(id) || findFamily(id));
    return id;
  }
  function findPerson(id) { return state.persons.find((p) => p.id === id); }
  function findFamily(id) { return state.families.find((f) => f.id === id); }
  // minuscolo e senza accenti, per confronti di ricerca tolleranti
  function norm(s) { return String(s || "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase(); }
  function fullName(p) { return (`${p.first || ""} ${p.last || ""}`).trim() || "(senza nome)"; }
  // Dimensione font del nome sulla carta: più piccolo per i nomi lunghi, così entra
  // su 2-3 righe senza ellissi (la carta ha altezza fissa).
  function nameFontSize(name) {
    const L = String(name || "").length;
    if (L <= 14) return 13;
    if (L <= 18) return 12;
    if (L <= 23) return 11;
    if (L <= 29) return 10;
    if (L <= 37) return 9;
    return 8.5;
  }
  // Iniziali per l'avatar (es. "Michela La Marca" -> "ML").
  function personInitials(p) {
    const f = String(p.first || "").trim(), l = String(p.last || "").trim();
    const s = (f ? f[0] : "") + (l ? l[0] : "");
    return (s || "–").toUpperCase();
  }
  // Tema chiaro/scuro (ricordato in localStorage; altrimenti segue il sistema).
  const THEME_KEY = "albero-theme";
  function applyTheme(t) {
    const dark = t === "dark";
    document.documentElement.setAttribute("data-theme", dark ? "dark" : "light");
    const b = document.getElementById("btnTheme");
    if (b) { b.textContent = dark ? "☀️" : "🌙"; b.title = dark ? "Tema chiaro" : "Tema scuro"; }
  }
  function initTheme() {
    let t = null; try { t = localStorage.getItem(THEME_KEY); } catch (_) {}
    if (t !== "dark" && t !== "light") t = (window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches) ? "dark" : "light";
    applyTheme(t);
  }
  function toggleTheme() {
    const next = document.documentElement.getAttribute("data-theme") === "dark" ? "light" : "dark";
    applyTheme(next);
    try { localStorage.setItem(THEME_KEY, next); } catch (_) {}
  }
  function familiesAsSpouse(id) { return state.families.filter((f) => f.husb === id || f.wife === id); }
  function familyAsChild(id) { return state.families.find((f) => f.children.includes(id)); }
  function partnerOf(famId, pid) { const f = findFamily(famId); return f ? (f.husb === pid ? f.wife : f.husb) : null; }

  // ---- UNIONI -------------------------------------------------------------
  // Ogni famiglia è UNA unione fra due persone (con i SUOI figli): una persona può
  // quindi avere più unioni (matrimonio, fidanzamento, convivenza, ex coniuge).
  // Retro-compatibilità: i dati vecchi non hanno `type`/`status` → matrimonio attuale.
  const UNION_TYPES = { matrimonio: "Matrimonio", fidanzamento: "Fidanzamento", convivenza: "Convivenza", ex: "Ex coniuge" };
  function unionType(f) { return f && UNION_TYPES[f.type] ? f.type : "matrimonio"; }
  function unionStatus(f) { return (f && f.status === "ex") || unionType(f) === "ex" ? "ex" : "attuale"; }
  function unionTypeLabel(f) { return UNION_TYPES[unionType(f)]; }
  // Etichetta breve usata nei pannelli, es. "Fidanzamento · attuale", "Matrimonio · ex".
  function unionShort(f) { return `${unionTypeLabel(f)} · ${unionStatus(f) === "ex" ? "ex" : "attuale"}`; }
  // Crea una nuova unione vuota (senza partner né figli) e la aggiunge allo stato.
  function newUnion(type, status) {
    const f = { id: newId("F"), husb: null, wife: null, children: [], marriageDate: "", marriagePlace: "", type: type || "matrimonio", status: status || "attuale" };
    state.families.push(f);
    return f;
  }
  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }
  function showToast(msg, ms = 3000) {
    const el = $("#syncStatus");
    el.classList.remove("conflict");
    el.textContent = msg; el.hidden = false;
    clearTimeout(el._t); el._t = setTimeout(() => { el.hidden = true; }, ms);
  }

  // Avviso persistente (non si chiude da solo): le ultime modifiche NON sono state
  // salvate perché qualcun altro ha scritto nel frattempo. Non sovrascriviamo mai in
  // automatico: l'utente deve ricaricare consapevolmente per vedere le ultime modifiche.
  function showConflictBanner() {
    const el = $("#syncStatus");
    clearTimeout(el._t);
    el.classList.add("conflict");
    el.hidden = false;
    el.innerHTML = "";
    const span = document.createElement("span");
    span.textContent = "⚠️ Le tue ultime modifiche non sono state salvate: qualcun altro ha modificato l'albero nel frattempo. ";
    const btn = document.createElement("button");
    btn.className = "btn btn-sm";
    btn.textContent = "Ricarica";
    btn.addEventListener("click", () => location.reload());
    el.appendChild(span);
    el.appendChild(btn);
  }

  // ============================================================ ACCESSO (login Google, protezione scrittura)
  // Chiunque abbia il link può GUARDARE l'albero senza accedere. Per MODIFICARE serve
  // accedere con un account Google presente nell'elenco qui sotto. L'elenco è solo per
  // l'interfaccia (mostrare subito un avviso chiaro): la protezione vera è nelle regole
  // Firestore (firestore.rules), che il server verifica comunque ad ogni scrittura.
  // Per aggiungere un familiare: aggiungi la sua email sia qui sia in firestore.rules,
  // poi incolla di nuovo le regole in Firebase Console → Firestore → Regole.
  const ALLOWED_EDITOR_EMAILS = ["pietrocarotighelli@gmail.com"];
  let currentUser = null; // firebase.User corrente, o null se non autenticato

  function isAuthorizedEditor(u) {
    return !!(u && u.email && ALLOWED_EDITOR_EMAILS.includes(u.email.toLowerCase()));
  }

  // Vero solo per l'account autorizzato: è l'unico che può creare/modificare/eliminare.
  // Tutti gli altri (ospiti non autenticati o account Google diversi) sono in sola lettura.
  function canEdit() { return isAuthorizedEditor(currentUser); }

  // Mostra/nasconde TUTTI i comandi di modifica. Il corpo della pagina parte già con la
  // classe "readonly" (index.html): finché non è certo che l'editor sia autenticato,
  // nessuno vede matite, "+ Persona", import, unioni o "Svuota albero".
  // La protezione vera resta comunque nelle regole Firestore (firestore.rules).
  function applyEditPermissions() {
    const editable = canEdit();
    document.body.classList.toggle("readonly", !editable);
    const chip = document.getElementById("roChip");
    if (chip) chip.hidden = editable;
  }

  function signInWithGoogle() {
    if (!window.auth) return;
    const provider = new firebase.auth.GoogleAuthProvider();
    window.auth.signInWithPopup(provider)
      .then(() => showToast("Accesso effettuato ✓ — riprova l'operazione."))
      .catch((e) => {
        if (e && e.code === "auth/popup-closed-by-user") return;
        console.warn("Accesso Google fallito", e);
        showToast("Accesso non riuscito");
      });
  }
  function signOutGoogle() { if (window.auth) window.auth.signOut(); }

  // Usata da tutte le azioni che modificano i dati. Se l'utente non è autenticato,
  // avvia il login e interrompe l'azione corrente: l'utente dovrà ripeterla dopo aver
  // effettuato l'accesso (i popup di login sono asincroni, l'azione in corso è sincrona).
  function ensureCanEdit() {
    if (isAuthorizedEditor(currentUser)) return true;
    if (currentUser) {
      alert(`L'account "${currentUser.email}" non è autorizzato a modificare questo albero.\nPuoi comunque consultarlo liberamente.`);
      return false;
    }
    signInWithGoogle();
    return false;
  }

  // Nome/email di chi modifica (per la cronologia), preso dall'account Google autenticato
  function getUserName() {
    if (!currentUser) return "Anonimo";
    return currentUser.displayName || currentUser.email || "Anonimo";
  }

  function renderAuthUI() {
    const el = $("#authArea");
    if (!el) return;
    el.innerHTML = "";
    if (currentUser && isAuthorizedEditor(currentUser)) {
      const span = document.createElement("span");
      span.className = "auth-who";
      span.textContent = `👤 ${currentUser.displayName || currentUser.email}`;
      const btn = document.createElement("button");
      btn.className = "btn btn-sm"; btn.textContent = "Esci";
      btn.addEventListener("click", signOutGoogle);
      el.appendChild(span); el.appendChild(btn);
    } else if (currentUser) {
      const span = document.createElement("span");
      span.className = "auth-who auth-unauthorized";
      span.title = "Questo account non è autorizzato a modificare l'albero";
      span.textContent = `👤 ${currentUser.email} (sola lettura)`;
      const btn = document.createElement("button");
      btn.className = "btn btn-sm"; btn.textContent = "Esci";
      btn.addEventListener("click", signOutGoogle);
      el.appendChild(span); el.appendChild(btn);
    } else {
      // Ospite: sola lettura. Il pulsante di accesso serve solo all'editor dell'albero.
      const chip = document.createElement("span");
      chip.id = "roChip";
      chip.className = "ro-chip";
      chip.title = "Sola lettura: le modifiche sono riservate all'account dell'albero";
      chip.innerHTML = `<span aria-hidden="true">👁</span><span class="ro-chip-t">Sola lettura</span>`;
      const btn = document.createElement("button");
      btn.className = "btn btn-sm btn-login"; btn.textContent = "Accedi con Google";
      btn.title = "Accesso riservato a chi gestisce l'albero";
      btn.addEventListener("click", signInWithGoogle);
      el.appendChild(chip); el.appendChild(btn);
    }
    applyEditPermissions();
  }

  function initAuth() {
    if (!window.auth) return;
    window.auth.onAuthStateChanged((u) => { currentUser = u; renderAuthUI(); });
  }

  // ============================================================ DATE (anno, giorno/mese, età)
  function yearOf(s) { const m = String(s || "").match(/\d{3,4}/); return m ? parseInt(m[0], 10) : null; }
  const MONTHS = { GEN: 1, JAN: 1, FEB: 2, MAR: 3, APR: 4, MAG: 5, MAY: 5, GIU: 6, JUN: 6, LUG: 7, JUL: 7, AGO: 8, AUG: 8, SET: 9, SEP: 9, OTT: 10, OCT: 10, NOV: 11, DIC: 12, DEC: 12 };
  function dayMonthOf(s) {
    s = String(s || "").trim();
    let m = s.match(/^(\d{1,2})[\/\-\.\s]+(\d{1,2})[\/\-\.\s]+\d{3,4}$/);
    if (m) { const d = +m[1], mo = +m[2]; if (d >= 1 && d <= 31 && mo >= 1 && mo <= 12) return { d, m: mo }; }
    m = s.match(/(\d{1,2})\s+([A-Za-z]{3,})/);
    if (m) { const mo = MONTHS[m[2].slice(0, 3).toUpperCase()]; const d = +m[1]; if (mo && d >= 1 && d <= 31) return { d, m: mo }; }
    return null;
  }
  // Data GEDCOM -> {y, d, m, approx}. L'anno da solo (o "ABT") è approssimativo.
  function parseGedDate(s) {
    const t = String(s || "").trim();
    if (!t) return null;
    const y = yearOf(t);
    if (y == null) return null;
    const dm = dayMonthOf(t);
    const approx = /(^|\s)(ABT|CIRCA|CA\.?|~)(\s|$)/i.test(t) || !dm;
    return { y, d: dm ? dm.d : null, m: dm ? dm.m : null, approx };
  }
  function todayParts() { const n = new Date(); return { y: n.getFullYear(), m: n.getMonth() + 1, d: n.getDate() }; }
  // Età esatta alla data di oggi (o alla data di morte, per i defunti): niente più
  // differenze di solo anno che sbagliavano di un anno prima del compleanno.
  function ageInfo(p) {
    const b = parseGedDate(p.birth); if (!b) return null;
    const dead = !!(p.death || p.deathPlace || p.deceased);
    const end = dead ? parseGedDate(p.death) : todayParts();
    if (!end) return null;
    let age = end.y - b.y;
    if (b.m && b.d && end.m && end.d && (end.m < b.m || (end.m === b.m && end.d < b.d))) age--;
    if (age < 0 || age >= 130) return null;
    return { age, approx: !!(b.approx || (dead && end.approx)) };
  }
  function ageOf(p) { const a = ageInfo(p); return a ? a.age : null; }
  function ageText(p, withYears, compact) {
    const a = ageInfo(p); if (!a) return "";
    return `${a.approx && compact ? "~" : ""}${a.age}${withYears ? " anni" : ""}${a.approx && !compact ? " (circa)" : ""}`;
  }
  // Regola UNICA usata da carte, ricerca, statistiche e legenda:
  //   living       = nato da meno di 105 anni, non segnalato deceduto -> puntino verde
  //   unknown      = nessuna data -> "?"; non è "in vita"
  //   assumedDead  = nato da oltre 105 anni senza data di morte -> deceduto, "?"
  //   deceased     = decesso registrato (con data) -> nessun marcatore
  //   deceasedUnknown = decesso segnalato ma senza data -> "?"
  function lifeStatus(p) {
    const dead = !!(p.death || p.deathPlace || p.deceased);
    const b = parseGedDate(p.birth);
    const a = ageInfo(p);
    if (dead) return { key: "deceased", deathUnknown: !p.death, age: a };
    if (!b) return { key: "unknown", deathUnknown: true, age: null };
    if (todayParts().y - b.y >= 105) return { key: "assumedDead", deathUnknown: true, age: a };
    return { key: "living", deathUnknown: false, age: a };
  }
  function isLiving(p) { return lifeStatus(p).key === "living"; }
  function statusClass(p) { const k = lifeStatus(p).key; return k === "living" || k === "unknown" ? "" : "deceased"; }
  function statusMarkup(p) {
    const st = lifeStatus(p);
    if (st.key === "living") return `<span class="living-dot" title="In vita"></span>`;
    if (st.deathUnknown) return `<span class="unknown-dot" title="Data di morte non nota">?</span>`;
    return "";
  }
  function placeMarkup(p) {
    const full = (p.birthPlace || p.deathPlace || "").trim();
    if (!full) return "";
    const short = shortPlace(full);
    // Se il nome del luogo è troppo lungo per la carta, lo omettiamo del tutto
    // (il luogo completo resta nella scheda) invece di troncarlo a metà parola.
    if (!short || short.length > 18) return "";
    return `<div class="place" title="${escapeHtml(full)}">📍 ${escapeHtml(short)}</div>`;
  }
  // ---- Data unica: il campo di testo resta la fonte di verità (compatibile con i dati
  // esistenti e con GEDCOM). L'unica opzione aggiuntiva è "circa", che scrive/toglie
  // il prefisso standard "ABT " senza mostrare una seconda data in parallelo.
  const GED_MONTHS = ["JAN","FEB","MAR","APR","MAY","JUN","JUL","AUG","SEP","OCT","NOV","DEC"];
  const IT_MONTHS = ["gennaio","febbraio","marzo","aprile","maggio","giugno","luglio","agosto","settembre","ottobre","novembre","dicembre"];
  function parseGuidedDate(text) {
    const t = String(text || "").trim();
    if (!t) return { d: "", m: "", y: "", c: false };
    let m = t.match(/^(?:(ABT|CIRCA|CA\.?|~)\s*)?(?:(\d{1,2})\s+)?(?:([A-Za-z]{3,})\s+)?(\d{3,4})$/i);
    if (m) {
      const mon = m[3] ? MONTHS[m[3].slice(0, 3).toUpperCase()] : null;
      if (m[3] && !mon) return null;
      if (m[2] && !mon) return null; // giorno senza mese: non è una data completa
      return { d: m[2] ? String(+m[2]) : "", m: mon ? GED_MONTHS[mon - 1] : "", y: m[4], c: !!m[1] };
    }
    m = t.match(/^(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{3,4})$/);
    if (m && +m[1] >= 1 && +m[1] <= 31 && +m[2] >= 1 && +m[2] <= 12) return { d: String(+m[1]), m: GED_MONTHS[+m[2] - 1], y: m[3], c: false };
    return null; // formato libero non riconosciuto: si lascia il testo com'è
  }
  function composeGuidedDate(v) {
    if (!v.y) return "";
    return (v.c ? "ABT " : "") + [v.d && v.m ? v.d : "", v.m, v.y].filter(Boolean).join(" ");
  }
  function setupDateHelper(inputId) {
    const input = $("#" + inputId);
    const box = document.createElement("span"); box.className = "date-approx";
    box.innerHTML = `<input type="checkbox" class="dh-c" /> Data approssimativa (circa)`;
    input.parentElement.appendChild(box);
    const cb = box.querySelector("input");
    box.addEventListener("click", (e) => { if (e.target !== cb && !cb.disabled) { cb.checked = !cb.checked; cb.dispatchEvent(new Event("change")); } });
    const syncFromText = () => {
      const v = parseGuidedDate(input.value);
      cb.checked = !!(v && v.c);
      cb.disabled = !v; // testo libero non riconosciuto: niente trasformazioni automatiche
    };
    cb.addEventListener("change", () => {
      let t = input.value.trim();
      if (!t) { cb.checked = false; return; }
      t = t.replace(/^(ABT|CIRCA|CA\.?|~)\s*/i, "");
      input.value = cb.checked ? "ABT " + t : t;
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    input.addEventListener("input", (e) => { if (e.isTrusted !== false) syncFromText(); });
    return syncFromText;
  }
  let dateHelpersSync = [];

  // Solo un avviso "morbido" nell'editor: il campo resta testo libero (compatibile con
  // GEDCOM e con date incerte tipo "verso il 1920"), ma se non troviamo un anno
  // plausibile età e compleanni non si potranno calcolare, quindi lo segnaliamo.
  function looksLikeValidDate(s) {
    s = String(s || "").trim();
    if (!s) return true;
    const y = yearOf(s);
    return y != null && y >= 1000 && y <= 2100;
  }

  // ============================================================ PERSISTENZA
  function saveView() { try { localStorage.setItem(VIEW_KEY, JSON.stringify(view)); } catch (_) {} }
  function loadView() { try { const v = JSON.parse(localStorage.getItem(VIEW_KEY) || "null"); if (v) Object.assign(view, v); } catch (_) {} view.scale = Math.min(2.5, Math.max(0.1, view.scale || 1)); }

  // ---------------------------------------------------------- CARICAMENTO
  // Ultima copia dell'albero ricevuta dal server: serve solo a disegnare subito
  // qualcosa mentre Firestore risponde. Resta sul dispositivo, non viene inviata.
  const CACHE_KEY = "albero-cache-v1-" + TREE_DOC_ID;
  let treeReady = false;        // true quando i dati del server sono arrivati
  let loadingWatchdog = null;
  let paintedFromCache = false;

  function readTreeCache() {
    try {
      const c = JSON.parse(localStorage.getItem(CACHE_KEY) || "null");
      if (c && Array.isArray(c.persons) && c.persons.length) return c;
    } catch (_) {}
    return null;
  }

  function writeTreeCache() {
    try { localStorage.setItem(CACHE_KEY, JSON.stringify({ persons: state.persons, families: state.families, seq, savedAt: Date.now() })); } catch (_) {}
  }

  // Mostra l'indicatore di caricamento. "soft" = l'albero è già visibile dalla copia
  // locale e si sta solo aggiornando: sfondo trasparente, si può già navigare.
  function showTreeLoading(soft) {
    const box = document.getElementById("treeLoading");
    if (!box) return;
    box.hidden = false;
    box.classList.toggle("soft", !!soft);
    box.classList.remove("timed-out");
    document.body.classList.add("app-loading");
    const t = document.getElementById("treeLoadingText");
    const s = document.getElementById("treeLoadingSub");
    const r = document.getElementById("treeLoadingRetry");
    if (t) t.textContent = soft ? "Aggiornamento dei dati…" : "Caricamento dell'albero…";
    if (s) s.textContent = soft ? "È visibile l'ultima copia salvata su questo dispositivo" : "Recupero dei dati da Firebase";
    if (r) r.hidden = true;
    clearTimeout(loadingWatchdog);
    // Se il server tarda, lo diciamo invece di lasciare un vuoto muto.
    loadingWatchdog = setTimeout(() => {
      if (treeReady) return;
      const b = document.getElementById("treeLoading");
      if (!b) return;
      b.classList.remove("soft");
      b.classList.add("timed-out");
      if (t) t.textContent = "Il caricamento sta impiegando più del previsto.";
      if (s) s.textContent = "Controlla la connessione e premi Riprova.";
      if (r) r.hidden = false;
    }, 8000);
  }

  function setTreeReady() {
    treeReady = true;
    clearTimeout(loadingWatchdog);
    document.body.classList.remove("app-loading");
    const box = document.getElementById("treeLoading");
    if (box) box.hidden = true;
  }

  function showTreeLoadError(msg) {
    const box = document.getElementById("treeLoading");
    if (!box) return;
    box.hidden = false;
    box.classList.remove("soft");
    box.classList.add("timed-out");
    const t = document.getElementById("treeLoadingText");
    const s = document.getElementById("treeLoadingSub");
    const r = document.getElementById("treeLoadingRetry");
    if (t) t.textContent = "Impossibile caricare l'albero.";
    if (s) s.textContent = msg;
    if (r) r.hidden = false;
  }

  // Copia indipendente (non condivide riferimenti con lo stato live), usata per i
  // pacchetti da scrivere su Firestore: eventuali modifiche locali fatte mentre il
  // salvataggio è in corso non alterano più i dati già inviati.
  function deepClone(x) {
    try { return structuredClone(x); } catch (_) { return JSON.parse(JSON.stringify(x)); }
  }

  // Un documento Firestore può pesare al massimo 1 MB: oltre quella soglia i salvataggi
  // iniziano a fallire (a volte senza un messaggio chiaro). Da quando le foto sono su
  // Storage il rischio è basso, ma testo e cronologia crescendo nel tempo potrebbero
  // comunque avvicinarsi al limite: avvisiamo per tempo, prima che diventi un problema.
  const SIZE_WARN_BYTES = 800 * 1024; // 80% del limite di 1 MB
  let sizeWarningShownAt = 0;
  function warnIfNearSizeLimit(persons, families) {
    try {
      const bytes = new Blob([JSON.stringify({ persons, families })]).size;
      if (bytes < SIZE_WARN_BYTES) return;
      // Non ripetere l'avviso più di una volta ogni 10 minuti (i salvataggi sono frequenti)
      if (Date.now() - sizeWarningShownAt < 10 * 60 * 1000) return;
      sizeWarningShownAt = Date.now();
      const mb = (bytes / (1024 * 1024)).toFixed(2);
      console.warn(`Documento vicino al limite Firestore: ${mb} MB su 1 MB`);
      alert(`Attenzione: l'albero occupa circa ${mb} MB su un limite di 1 MB per il salvataggio. Continuando a crescere, i salvataggi potrebbero iniziare a fallire. Contatta chi gestisce il sito.`);
    } catch (_) { /* stima best-effort, non deve mai bloccare il salvataggio */ }
  }

  function updateUndoState() {
    const b = document.getElementById("btnUndo");
    if (b) {
      b.disabled = !sessionChanged;
      b.title = sessionChanged ? "Annulla l'ultima modifica" : "Nessuna modifica da annullare in questa sessione";
    }
    const h = document.getElementById("histUndo");
    if (h) h.disabled = !sessionChanged;
  }

  function save(label) {
    if (!window.db) return;
    // Doppia protezione: anche se un comando di modifica sfuggisse al controllo
    // dell'interfaccia, da qui non parte nessuna scrittura se non è l'editor autorizzato.
    if (!canEdit()) { console.warn("Scrittura bloccata: utente in sola lettura"); return; }
    sessionChanged = true;
    updateUndoState();
    clearTimeout(saveTimer);
    showToast("Salvando…", 60000);
    saveTimer = setTimeout(() => {
      const who = getUserName();
      const what = label || "Modifica";
      const persons = deepClone(state.persons);
      const families = deepClone(state.families);
      warnIfNearSizeLimit(persons, families);
      const docRef = window.db.collection("trees").doc(TREE_DOC_ID);
      // Transazione: legge la versione (rev) attuale sul server e scrive solo se
      // combacia con l'ultima versione vista da questo dispositivo. Se nel frattempo
      // un altro dispositivo ha già salvato, NON sovrascriviamo silenziosamente:
      // annulliamo e avvisiamo l'utente (vedi showConflictBanner).
      window.db.runTransaction((tx) => tx.get(docRef).then((snap) => {
        const serverData = snap.exists ? snap.data() : null;
        const serverRev = serverData && typeof serverData.rev === "number" ? serverData.rev : 0;
        if (serverRev !== lastKnownRev) {
          const err = new Error("Conflitto: il documento è stato modificato da un altro dispositivo.");
          err.isConflict = true;
          throw err;
        }
        const newRev = serverRev + 1;
        const newHistory = historyLog.concat([{ t: Date.now(), who, a: what }]).slice(-100);
        tx.set(docRef, {
          persons, families, seq,
          history: newHistory,
          rev: newRev,
          updatedBy: who,
          updatedAt: firebase.firestore.FieldValue.serverTimestamp(),
        });
        return { newRev, newHistory };
      }))
        .then(({ newRev, newHistory }) => {
          lastKnownRev = newRev;
          historyLog = newHistory;
          saveTimer = null;
          showToast("Salvato ✓");
          // Backup automatico: copia indipendente di questa versione, così anche uno
          // "Svuota" o una modifica sbagliata restano recuperabili. Non blocca l'utente:
          // se fallisce, il salvataggio principale (già andato a buon fine) non è toccato.
          saveVersionSnapshot(newRev, { persons, families, seq }, who, what);
        })
        .catch((e) => {
          saveTimer = null;
          if (e && e.isConflict) { console.warn(e.message); showConflictBanner(); }
          else { console.warn("Firestore save failed", e); showToast("Errore salvataggio"); }
        });
    }, 1200);
  }

  // ============================================================ VERSIONI SALVATE (backup automatico)
  // Ad ogni salvataggio riuscito, una copia indipendente dei dati finisce in
  // trees/main/versions/{rev}. Si tengono solo le ultime MAX_VERSIONS, per non far
  // crescere il database all'infinito. Serve per recuperare dati persi (bug, errori,
  // "Svuota" per sbaglio) anche senza un backup JSON manuale.
  const MAX_VERSIONS = 50;
  function versionsCollection() { return window.db.collection("trees").doc(TREE_DOC_ID).collection("versions"); }

  function saveVersionSnapshot(rev, snapshot, who, what) {
    if (!window.db) return;
    const docId = String(rev).padStart(8, "0"); // ordinabile anche come stringa
    versionsCollection().doc(docId).set({
      rev,
      persons: snapshot.persons,
      families: snapshot.families,
      seq: snapshot.seq,
      who,
      what,
      savedAt: firebase.firestore.FieldValue.serverTimestamp(),
    })
      .then(pruneOldVersions)
      .catch((e) => console.warn("Backup automatico della versione fallito (non blocca il salvataggio)", e));
  }

  function pruneOldVersions() {
    if (!window.db) return;
    versionsCollection().orderBy("rev", "desc").get()
      .then((snap) => {
        const extra = snap.docs.slice(MAX_VERSIONS);
        if (!extra.length) return;
        const batch = window.db.batch();
        extra.forEach((d) => batch.delete(d.ref));
        return batch.commit();
      })
      .catch((e) => console.warn("Pulizia delle vecchie versioni fallita", e));
  }

  // Elenco delle ultime versioni salvate, per la modale Cronologia. Restituisce una
  // Promise che risolve in un array di { id, rev, who, what, savedAt, persons, families, seq }.
  function listRecentVersions() {
    if (!window.db) return Promise.resolve([]);
    return versionsCollection().orderBy("rev", "desc").limit(MAX_VERSIONS).get()
      .then((snap) => snap.docs.map((d) => Object.assign({ id: d.id }, d.data())))
      .catch((e) => { console.warn("Impossibile leggere le versioni salvate", e); return []; });
  }

  // Ripristina una versione salvata: sostituisce lo stato corrente con quello della
  // versione scelta e lo salva come NUOVA revisione (la versione originale resta intatta
  // nello storico, non viene toccata: si può sempre tornare indietro di nuovo).
  // Applica una versione senza chiedere conferma (la conferma la gestisce il chiamante).
  function applyVersion(v, label) {
    state = { persons: deepClone(v.persons), families: deepClone(v.families) };
    seq = typeof v.seq === "number" ? v.seq : seq;
    ensurePersonSources();
    save(label); render(); closeModal();
  }

  function restoreVersion(v) {
    if (!ensureCanEdit()) return;
    const when = v.savedAt && v.savedAt.toDate ? v.savedAt.toDate() : null;
    const whenStr = when ? new Intl.DateTimeFormat("it-IT", { dateStyle: "short", timeStyle: "short" }).format(when) : "";
    if (!confirm(`Ripristinare l'albero allo stato salvato ${whenStr ? `il ${whenStr}` : ""} (${v.persons.length} persone)?\n\nLo stato attuale non andrà perso: diventerà a sua volta una versione recuperabile.`)) return;
    applyVersion(v, `Ripristino alla versione del ${whenStr || v.id}`);
  }

  // Annulla l'ultima modifica ripristinando lo stato precedente (la versione salvata
  // immediatamente prima dell'ultima). Lo stato attuale resta recuperabile come versione.
  function undoLastChange() {
    if (!ensureCanEdit()) return;
    listRecentVersions().then((versions) => {
      if (!versions || versions.length < 2) {
        alert("Non c'è una modifica precedente da annullare (lo storico delle versioni è ancora breve).");
        return;
      }
      const last = versions[0], prev = versions[1];
      const fmt = new Intl.DateTimeFormat("it-IT", { dateStyle: "short", timeStyle: "short" });
      const when = prev.savedAt && prev.savedAt.toDate ? fmt.format(prev.savedAt.toDate()) : "—";
      const what = last.what || "ultima modifica";
      if (!confirm(`Annullare l'ultima modifica?\n\nUltima modifica: ${what}\nSi tornerà allo stato precedente (versione del ${when}, ${(prev.persons || []).length} persone).\n\nLo stato attuale resterà recuperabile come versione.`)) return;
      closeModal();
      applyVersion(prev, `Annullata l'ultima modifica (${what})`);
    });
  }

  let seededOnce = false;
  function startListening() {
    if (unsubscribeSnapshot) unsubscribeSnapshot();
    unsubscribeSnapshot = window.db.collection("trees").doc(TREE_DOC_ID).onSnapshot(
      (snap) => {
        // IMPORTANTISSIMO: non agire mai su dati provenienti dalla cache offline.
        // Una lettura offline può sembrare "vuota" e causare una sovrascrittura.
        if (snap.metadata && snap.metadata.fromCache) return;

        if (!snap.exists) {
          // Il documento è davvero assente sul server: crea i dati iniziali UNA sola volta.
          if (!seededOnce) { seededOnce = true; seedData(); save("Creazione dati iniziali"); render(); fitToScreen(); writeTreeCache(); }
          setTreeReady();
          return;
        }
        const data = snap.data();
        if (!data) return;
        // Aggiorna lo stato solo se non c'è un salvataggio pendente (evita flickering)
        if (!saveTimer) {
          state = { persons: data.persons || [], families: data.families || [] };
          seq = data.seq || 1;
          historyLog = Array.isArray(data.history) ? data.history : [];
          lastKnownRev = typeof data.rev === "number" ? data.rev : 0;
          ensurePersonSources();
          render();
          writeTreeCache();
          if (!treeReady) {
            setTreeReady();
            // Primo disegno con i dati veri: inquadra la vista corrente. Se avevamo già
            // disegnato la copia locale, la posizione è la stessa e non serve spostare.
            if (!paintedFromCache) {
              const pid = viewState.focusId;
              if (viewState.mode === "all") setTimeout(() => startAllView(true), 30);
              else if (pid) setTimeout(() => centerOnPerson(pid, true), 30);
            }
          }
        } else if (!treeReady) {
          // I dati locali sono già validi: sblocca l'interfaccia mentre il salvataggio finisce.
          setTreeReady();
        }
      },
      (err) => {
        console.warn("Firestore listener error", err);
        showToast("Errore connessione");
        if (!treeReady) showTreeLoadError("Controlla la connessione e premi Riprova.");
      }
    );
  }

  // ============================================================ COMPRESSIONE FOTO
  function compressPhoto(dataUrl) {
    return new Promise((resolve) => {
      const img = new Image();
      img.onload = () => {
        const MAX = 300;
        let w = img.width, h = img.height;
        if (w > MAX || h > MAX) {
          if (w > h) { h = Math.round(h * MAX / w); w = MAX; }
          else { w = Math.round(w * MAX / h); h = MAX; }
        }
        const c = document.createElement("canvas");
        c.width = w; c.height = h;
        c.getContext("2d").drawImage(img, 0, 0, w, h);
        resolve(c.toDataURL("image/jpeg", 0.75));
      };
      img.onerror = () => resolve(dataUrl);
      img.src = dataUrl;
    });
  }

  // Le foto NON vengono più salvate dentro al documento Firestore (un documento può
  // pesare al massimo 1 MB: con ~30-40 foto i salvataggi comincerebbero a fallire).
  // Vengono caricate su Firebase Storage; nel documento resta solo l'URL (poche decine
  // di byte). Un nome file diverso ad ogni caricamento evita che la cache del browser
  // mostri per un attimo la foto precedente dopo una sostituzione.
  function uploadPhoto(personId, dataUrl) {
    if (!window.storage) return Promise.reject(new Error("Firebase Storage non disponibile"));
    const folder = TREE_DOC_ID === "test" ? "photos-test" : "photos";
    const path = `${folder}/${personId}-${Date.now()}.jpg`;
    return window.storage.ref(path).putString(dataUrl, "data_url", { contentType: "image/jpeg" })
      .then((snap) => snap.ref.getDownloadURL());
  }

  // Cancellazione della foto da Storage: solo "best effort", non deve mai bloccare né
  // far fallire il salvataggio principale (già andato a buon fine quando viene chiamata).
  function deletePhotoBestEffort(url) {
    if (!url || !window.storage) return;
    try {
      window.storage.refFromURL(url).delete().catch((e) => console.warn("Rimozione foto da Storage fallita (non bloccante)", e));
    } catch (e) { console.warn("Rimozione foto da Storage fallita (non bloccante)", e); }
  }

  // ============================================================ RAMI COMPRESSI
  // collapsedUp: insieme di persone di cui è nascosto il ramo ascendente (la "dinastia").
  // Preferenza LOCALE (non condivisa): salvata in localStorage.
  // Scelta della linea genealogica per ogni coppia "in conflitto" (entrambi i coniugi
  // hanno ascendenza nell'albero). Default: linea MASCHILE (marito). 'W' = linea femminile.
  // Preferenza LOCALE (per dispositivo), non condivisa.
  const LINEAGE_KEY = "albero-lineage-v1";
  let lineageChoice = {}; // famId -> 'H' | 'W'
  function saveLineage() { try { localStorage.setItem(LINEAGE_KEY, JSON.stringify(lineageChoice)); } catch (_) {} }
  function loadLineage() { try { lineageChoice = JSON.parse(localStorage.getItem(LINEAGE_KEY) || "{}") || {}; } catch (_) { lineageChoice = {}; } }

  // Mappe di parentela
  function buildGraph() {
    const byId = {}; state.persons.forEach((p) => (byId[p.id] = p));
    const parent = {}, child = {}, spouse = {};
    state.persons.forEach((p) => { parent[p.id] = []; child[p.id] = []; spouse[p.id] = []; });
    for (const f of state.families) {
      const h = f.husb && byId[f.husb] ? f.husb : null;
      const w = f.wife && byId[f.wife] ? f.wife : null;
      if (h && w) { spouse[h].push(w); spouse[w].push(h); }
      for (const c of f.children) { if (!byId[c]) continue; if (h) { parent[c].push(h); child[h].push(c); } if (w) { parent[c].push(w); child[w].push(c); } }
    }
    return { byId, parent, child, spouse };
  }

  // Numero di discendenti unici (tutti i livelli). Usato per il badge dei capostipiti
  // e per spiegare la differenza con le persone della famiglia stretta.
  function countDescendants(id) {
    const g = buildGraph();
    const seen = new Set([id]);
    const st = [...(g.child[id] || [])];
    while (st.length) {
      const x = st.pop();
      if (seen.has(x)) continue;
      seen.add(x);
      for (const y of g.child[x] || []) st.push(y);
    }
    return seen.size - 1;
  }

  // Coppia "in conflitto" di cui la persona fa parte (entrambi i coniugi hanno ascendenza).
  function clashCoupleOf(id) {
    const g = buildGraph();
    for (const f of state.families) {
      if ((f.husb === id || f.wife === id) && f.husb && f.wife && g.byId[f.husb] && g.byId[f.wife]) {
        if (g.parent[f.husb].length && g.parent[f.wife].length) return f;
      }
    }
    return null;
  }
  function chosenSpouse(f) { return (lineageChoice[f.id] || "H") === "H" ? f.husb : f.wife; }
  function closedSpouse(f) { return (lineageChoice[f.id] || "H") === "H" ? f.wife : f.husb; }

  // Persone nascoste: per ogni coppia in conflitto si nasconde la DINASTIA del coniuge
  // non scelto. Si "inonda" partendo dai suoi genitori, bloccando il coniuge stesso:
  // così restano visibili lui e i suoi discendenti, mentre spariscono i suoi antenati
  // e i rami collaterali (fratelli ecc.) di quella dinastia.
  function computeHidden() {
    const g = buildGraph();
    const clashFams = state.families.filter((f) =>
      f.husb && f.wife && g.byId[f.husb] && g.byId[f.wife] && g.parent[f.husb].length && g.parent[f.wife].length);
    if (!clashFams.length) return new Set();

    const hidden = new Set();
    // 1) Nascondi l'ASCENDENZA (antenati diretti, solo verso l'alto) del coniuge non scelto.
    //    Solo verso l'alto: niente cascata verso i discendenti.
    for (const f of clashFams) {
      const cs = closedSpouse(f);
      const stack = [...g.parent[cs]];
      while (stack.length) { const a = stack.pop(); if (hidden.has(a)) continue; hidden.add(a); for (const p of g.parent[a]) stack.push(p); }
    }
    // Un coniuge scelto/non scelto (mostrato nella coppia) non va mai nascosto.
    for (const f of clashFams) { hidden.delete(chosenSpouse(f)); hidden.delete(closedSpouse(f)); }
    // 2) Pulizia: nascondi i collaterali "foglia" (senza figli) i cui genitori sono
    //    tutti nascosti — così non restano carte orfane staccate (es. un fratello del
    //    coniuge i cui genitori sono ora nascosti). Non tocca chi ha discendenti.
    let changed = true;
    while (changed) {
      changed = false;
      for (const p of state.persons) {
        if (hidden.has(p.id)) continue;
        if (g.child[p.id].length === 0 && g.parent[p.id].length && g.parent[p.id].every((x) => hidden.has(x))) { hidden.add(p.id); changed = true; }
      }
    }
    for (const f of clashFams) { hidden.delete(chosenSpouse(f)); hidden.delete(closedSpouse(f)); }
    return hidden;
  }

  function toggleLineage(id) {
    const f = clashCoupleOf(id);
    if (!f) return;
    lineageChoice[f.id] = (lineageChoice[f.id] || "H") === "H" ? "W" : "H";
    saveLineage(); render();
  }

  // ============================================================ VISTA NAVIGABILE (stile MyHeritage)
  // Preferenza LOCALE per dispositivo. mode:
  //   'all'         -> tutto l'albero (comportamento storico, fallback)
  //   'family'      -> focus + N generazioni su/giù (default navigabile)
  //   'ancestors'   -> solo ascendenti del focus
  //   'descendants' -> solo discendenti del focus
  // v3: il punto di partenza è cambiato (famiglia di Giovanni Caroti), quindi si
  // ignorano le preferenze salvate dalle versioni precedenti.
  const VIEWSTATE_KEY = "albero-viewstate-v3";
  const viewState = { mode: "family", focusId: null, upGens: 2, downGens: 2, expUp: {}, expDown: {}, colUp: {}, colDown: {} };
  function saveViewState() { try { localStorage.setItem(VIEWSTATE_KEY, JSON.stringify(viewState)); } catch (_) {} }
  function loadViewState() {
    try { const d = JSON.parse(localStorage.getItem(VIEWSTATE_KEY) || "null"); if (d) Object.assign(viewState, d); } catch (_) {}
    for (const k of ["expUp", "expDown", "colUp", "colDown"]) if (!viewState[k]) viewState[k] = {};
  }

  // Insieme delle persone da mostrare + info sui rami nascosti (per le frecce +/–)
  function computeView() {
    const g = buildGraph();
    if (viewState.mode !== "all" && !viewState.focusId && state.persons.length) viewState.focusId = pickDefaultFocus();
    if (viewState.mode === "all" || !viewState.focusId || !g.byId[viewState.focusId]) return { visible: null, branch: {}, g };
    const vis = new Set([viewState.focusId]);
    const up = viewState.mode === "descendants" ? 0 : viewState.mode === "ancestors" ? 99 : viewState.upGens;
    // In modalità Famiglia si scende fino all'ULTIMA foglia (tutta la discendenza del
    // focus), oltre gli ascendenti immediati mostrati sopra: cliccando una persona la
    // si vede con tutta la sua prole fino all'ultimo discendente.
    const down = viewState.mode === "ancestors" ? 0 : 99;
    // Biforcazione ascendente: da una coppia si prosegue verso l'alto UNA linea sola
    // (di default il marito → patrilineare). Espandere un coniuge (expUp) fa da
    // interruttore: si segue la SUA linea e si nasconde quella del partner. Così le due
    // dinastie di nonni non si scontrano mai e c'è sempre una sola linea per biforcazione.
    const chooseSide = (parents) => {
      const expd = parents.find((p) => viewState.expUp[p]);
      if (expd) return expd;
      const withAnc = parents.filter((p) => g.parent[p].length);
      return withAnc.find((p) => g.byId[p] && g.byId[p].sex === "M") || withAnc[0] || parents[0];
    };
    // Profondità massima già esplorata per nodo: evita ricorsioni esplosive (grafi
    // densi/incrociati) e i cicli, che prima potevano far fallire il rendering.
    const seenUp = new Map(), seenDown = new Map();
    const climb = (id, b) => {
      if (viewState.colUp[id]) return;
      if (!(b > 0 || viewState.expUp[id])) return;
      const prev = seenUp.get(id);
      if (prev != null && prev >= b) return;
      seenUp.set(id, b);
      const parents = g.parent[id];
      for (const p of parents) vis.add(p);              // mostra sempre la coppia dei genitori
      if (parents.length) {
        const next = chooseSide(parents);
        if (next) climb(next, b - 1);                   // ...ma sali una linea sola
      }
    };
    const descend = (id, b) => {
      if (viewState.colDown[id]) return;
      if (!(b > 0 || viewState.expDown[id])) return;
      const prev = seenDown.get(id);
      if (prev != null && prev >= b) return;
      seenDown.set(id, b);
      for (const c of g.child[id]) { vis.add(c); descend(c, b - 1); }
    };
    climb(viewState.focusId, up); descend(viewState.focusId, down);
    // coniugi + espansioni per-nodo, fino a stabilità
    let changed = true;
    while (changed) {
      changed = false;
      for (const id of [...vis]) {
        for (const s of g.spouse[id]) if (g.byId[s] && !vis.has(s)) { vis.add(s); changed = true; }
        if (viewState.expUp[id]) for (const p of g.parent[id]) if (!vis.has(p)) { vis.add(p); changed = true; }
        if (viewState.expDown[id]) for (const c of g.child[id]) if (!vis.has(c)) { vis.add(c); changed = true; }
      }
    }
    // In vista "Famiglia" le altre unioni del PARTNER del focus vanno mostrate complete:
    // altrimenti il partner compare con l'altro coniuge ma senza i loro figli (coppia
    // "troncata"). Si aggiungono l'altro partner e i SUOI figli — sempre sotto quella
    // coppia, mai sotto il focus. Un solo livello: il resto resta dietro le frecce +N.
    if (viewState.mode === "family") {
      for (const sp of g.spouse[viewState.focusId] || []) {
        for (const f of state.families) {
          if (f.husb !== sp && f.wife !== sp) continue;
          const other = f.husb === sp ? f.wife : f.husb;
          if (!other || other === viewState.focusId || !g.byId[other]) continue;
          vis.add(other);
          for (const c of f.children) if (g.byId[c]) vis.add(c);
        }
      }
    }
    const countHidden = (id, nb) => {
      const seen = new Set(); const st = [...nb[id]]; let n = 0;
      while (st.length) { const x = st.pop(); if (seen.has(x)) continue; seen.add(x); if (!vis.has(x)) n++; for (const y of nb[x]) st.push(y); }
      return n;
    };
    const branch = {};
    for (const id of vis) {
      branch[id] = {
        hasUp: g.parent[id].length > 0, hasDown: g.child[id].length > 0,
        upShown: g.parent[id].some((p) => vis.has(p)), downShown: g.child[id].some((c) => vis.has(c)),
        hiddenUp: countHidden(id, g.parent), hiddenDown: countHidden(id, g.child),
      };
    }
    return { visible: vis, branch, g };
  }

  function setFocus(id) {
    if (!findPerson(id)) return;
    viewState.focusId = id;
    if (viewState.mode === "all") viewState.mode = "family";
    // ogni cambio focus riparte con la finestra pulita
    viewState.expUp = {}; viewState.expDown = {}; viewState.colUp = {}; viewState.colDown = {};
    saveViewState();
    render(true);
    setTimeout(() => centerOnPerson(id, true), 30);
    updateViewChrome();
  }
  // Clic sulla carta (e sui capostipiti in "Tutto"): famiglia della persona in vista
  // Discendenti, centrata ed evidenziata. La scheda si apre solo con il pulsante ℹ.
  function focusFamily(id) {
    if (!findPerson(id)) return;
    closeDetail();
    viewState.focusId = id;
    setViewMode("descendants", true);
  }

  function setViewMode(mode, fit) {
    viewState.mode = mode;
    if (mode !== "all" && !viewState.focusId) viewState.focusId = pickDefaultFocus();
    viewState.expUp = {}; viewState.expDown = {}; viewState.colUp = {}; viewState.colDown = {};
    saveViewState();
    render(true);
    if (mode === "all") setTimeout(() => startAllView(true), 30);
    else if (viewState.focusId) {
      // Nelle viste a focus inquadra tutto il ramo (centrato); solo il clic su una
      // persona usa centerOnPerson per portarla al centro.
      setTimeout(() => { if (fit !== false) fitToScreen(true, 0.55); else centerOnPerson(viewState.focusId, true); }, 30);
    }
    updateViewChrome();
  }
  function isAncestorOfFocus(id, g) {
    const seen = new Set(); const st = [...g.parent[viewState.focusId]];
    while (st.length) { const x = st.pop(); if (x === id) return true; if (seen.has(x)) continue; seen.add(x); for (const p of g.parent[x]) st.push(p); }
    return false;
  }
  function toggleBranch(id, dir) {
    const exp = dir === "up" ? viewState.expUp : viewState.expDown;
    if (exp[id]) {
      delete exp[id]; // torna alla linea di default (marito)
    } else {
      const g = buildGraph();
      // Se allargo l'ascendenza di qualcuno che NON è un antenato del focus (es. il
      // coniuge di un discendente), la sua dinastia si scontrerebbe con la famiglia del
      // focus: allora ri-centro su di lui, così vedo la SUA genealogia senza incroci.
      if (dir === "up" && id !== viewState.focusId && !isAncestorOfFocus(id, g)) { setFocus(id); return; }
      exp[id] = true;
      // Interruttore: seguendo la MIA linea, smetto di seguire quella del coniuge.
      if (dir === "up") for (const s of g.spouse[id]) delete viewState.expUp[s];
    }
    saveViewState(); render(true);
  }
  // Persona di partenza dell'albero: Giovanni Caroti (1869 ca., Ponsacco) con moglie
  // e figli. Tra gli omonimi si preferisce quello che ha davvero una famiglia
  // nell'albero (figli e coniuge). Se non c'è, si ripiega su una generazione
  // "cerniera" (con genitori e figli) il più recente possibile.
  function pickDefaultFocus() {
    if (!state.persons.length) return null;
    const g = buildGraph();
    let giovanni = null, johnScore = -1;
    for (const p of state.persons) {
      if (!hasName(p, "giovanni", "caroti")) continue;
      // 2 punti per i figli, 1 per il coniuge: vince quello con la famiglia più ricca
      // (a pari merito resta il primo trovato).
      const score = (g.child[p.id].length ? 2 : 0) + (g.spouse[p.id].length ? 1 : 0);
      if (score > johnScore) { johnScore = score; giovanni = p; }
    }
    if (giovanni) return giovanni.id;
    let best = state.persons[0].id, bestScore = -Infinity;
    for (const p of state.persons) {
      const score = (g.parent[p.id].length ? 1000 : 0) + (g.child[p.id].length ? 1000 : 0) + (yearOf(p.birth) || 0);
      if (score > bestScore) { bestScore = score; best = p.id; }
    }
    return best;
  }

  // ============================================================ INDICE DEI CAPOSTIPITI
  // Modalità "Tutto": invece di disegnare le ~170 persone su un'unica striscia
  // illeggibile, mostra un indice cliccabile delle "radici" dell'albero (persone senza
  // genitori registrati). Un clic entra in modalità Discendenti su quella persona, dove
  // il motore di layout a focus (già collaudato) mostra bene una singola dinastia.
  function computeRootsLayout() {
    const g = buildGraph();
    const roots = state.persons.filter((p) => !familyAsChild(p.id));
    function countDescendants(id) {
      const seen = new Set(); const st = [...g.child[id]]; seen.add(id);
      let n = 0;
      while (st.length) {
        const x = st.pop();
        if (seen.has(x)) continue;
        seen.add(x); n++;
        for (const c of g.child[x]) st.push(c);
      }
      return n;
    }
    const withCount = roots.map((p) => ({ p, n: countDescendants(p.id) }));
    // Le dinastie più numerose per prime; a parità, ordine alfabetico.
    withCount.sort((a, b) => b.n - a.n || fullName(a.p).localeCompare(fullName(b.p), "it"));

    const GAP_X = 66, GAP_Y = 100;
    const avail = Math.max(CARD_W, (viewportEl.clientWidth || 1000) - 80);
    const cols = Math.max(3, Math.floor((avail + GAP_X) / (CARD_W + GAP_X)));
    const pos = {}, countsById = {};
    withCount.forEach((x, i) => {
      const col = i % cols, row = Math.floor(i / cols);
      pos[x.p.id] = { x: col * (CARD_W + GAP_X), y: row * (CARD_H + GAP_Y) };
      countsById[x.p.id] = x.n;
    });
    const rows = Math.ceil(withCount.length / cols) || 1;
    const width = cols * (CARD_W + GAP_X) - GAP_X;
    const height = rows * (CARD_H + GAP_Y) - GAP_Y;
    return { pos, segs: [], linksSvg: "", width: Math.max(width, 1), height: Math.max(height, 1), countsById, rootsCount: withCount.length };
  }

  // ============================================================ LAYOUT (a livelli, stile Sugiyama)
  function computeLayout() {
    // In modalità focus la vista decide la visibilità; la linea M/F vale solo in 'all'.
    const inView = currentView.visible; // Set oppure null (=tutti)
    const hidden = inView ? new Set() : computeHidden();
    const show = (id) => (!hidden.has(id)) && (!inView || inView.has(id));
    const persons = state.persons.filter((p) => show(p.id));
    const families = state.families
      .map((f) => ({ id: f.id, husb: f.husb && show(f.husb) ? f.husb : null, wife: f.wife && show(f.wife) ? f.wife : null, children: f.children.filter((c) => show(c)) }))
      .filter((f) => f.husb || f.wife || f.children.length);
    if (!persons.length) return { pos: {}, segs: [], linksSvg: "", width: 0, height: 0 };

    const byId = {}; persons.forEach((p) => (byId[p.id] = p));

    // --- Adiacenze precalcolate ---
    const parentMap = {}, childMap = {}, spouseMap = {}, childFam = {};
    persons.forEach((p) => { parentMap[p.id] = []; childMap[p.id] = []; spouseMap[p.id] = []; });
    for (const f of families) {
      const h = f.husb && byId[f.husb] ? f.husb : null;
      const w = f.wife && byId[f.wife] ? f.wife : null;
      if (h && w) { spouseMap[h].push(w); spouseMap[w].push(h); }
      for (const c of f.children) {
        if (!byId[c]) continue;
        childFam[c] = f;
        if (h) { parentMap[c].push(h); childMap[h].push(c); }
        if (w) { parentMap[c].push(w); childMap[w].push(c); }
      }
    }

    // --- 1) Generazioni (riga verticale) ---
    const gen = {};
    (function () {
      function g(id, st) {
        if (id in gen) return gen[id];
        if (st.has(id)) return 0;
        st.add(id);
        let v = 0;
        for (const p of parentMap[id]) v = Math.max(v, g(p, st) + 1);
        st.delete(id); gen[id] = v; return v;
      }
      persons.forEach((p) => g(p.id, new Set()));
      for (let it = 0; it < persons.length + 5; it++) {
        let changed = false;
        for (const f of families) {
          if (f.husb && f.wife && byId[f.husb] && byId[f.wife]) {
            const m = Math.max(gen[f.husb], gen[f.wife]);
            if (gen[f.husb] !== m) { gen[f.husb] = m; changed = true; }
            if (gen[f.wife] !== m) { gen[f.wife] = m; changed = true; }
          }
        }
        for (const f of families) {
          const ps = [f.husb, f.wife].filter((x) => x && byId[x]);
          if (!ps.length) continue;
          const pg = Math.max(...ps.map((x) => gen[x]));
          for (const c of f.children) if (byId[c] && gen[c] <= pg) { gen[c] = pg + 1; changed = true; }
        }
        // "Pull-down": chi non ha vincoli sopra (o ha margine) viene avvicinato
        // appena sopra i propri figli, per evitare connettori lunghissimi.
        for (const p of persons) {
          const kids = childMap[p.id];
          if (!kids.length) continue;
          const minChild = Math.min(...kids.map((c) => gen[c]));
          const lower = parentMap[p.id].length ? Math.max(...parentMap[p.id].map((x) => gen[x])) + 1 : 0;
          const target = minChild - 1;
          if (target > gen[p.id] && target >= lower) { gen[p.id] = target; changed = true; }
        }
        if (!changed) break;
      }
    })();

    const maxGen = Math.max(...persons.map((p) => gen[p.id]));

    // --- 2) Ordine iniziale (DFS) + righe ---
    const order = new Map(); let oc = 0; const vis = new Set();
    function dfs(id) {
      if (vis.has(id)) return;
      vis.add(id); order.set(id, oc++);
      for (const s of spouseMap[id]) if (!vis.has(s)) { vis.add(s); order.set(s, oc++); }
      for (const c of childMap[id]) dfs(c);
    }
    persons.filter((p) => parentMap[p.id].length === 0).sort((a, b) => gen[a.id] - gen[b.id]).forEach((f) => dfs(f.id));
    persons.forEach((p) => { if (!vis.has(p.id)) dfs(p.id); });

    const rows = [];
    for (let i = 0; i <= maxGen; i++) rows[i] = [];
    persons.forEach((p) => rows[gen[p.id]].push(p.id));
    rows.forEach((r) => r.sort((a, b) => order.get(a) - order.get(b)));

    // --- Unità per riga (coppia = unità atomica) ---
    const unitOf = {};
    const rowUnits = [];
    for (let g = 0; g <= maxGen; g++) {
      const used = new Set(), units = [];
      // Adiacenza coniugale nella stessa generazione (per formare i "cluster di matrimoni")
      const spAdj = {};
      for (const id of rows[g]) spAdj[id] = spouseMap[id].filter((s) => gen[s] === g);
      // Ordina un cluster come un cammino, così ogni coppia sposata è adiacente
      // (es. matrimoni multipli: coniuge1 — persona — coniuge2).
      const orderCluster = (cluster) => {
        if (cluster.length <= 1) return cluster.slice();
        const set = new Set(cluster);
        const start = cluster.find((id) => spAdj[id].filter((s) => set.has(s)).length === 1) || cluster[0];
        const seen = new Set([start]), path = [start];
        let cur = start;
        while (path.length < cluster.length) {
          const nxt = spAdj[cur].find((s) => set.has(s) && !seen.has(s));
          if (nxt) { seen.add(nxt); path.push(nxt); cur = nxt; }
          else { const rem = cluster.find((id) => !seen.has(id)); if (!rem) break; seen.add(rem); path.push(rem); cur = rem; }
        }
        return path;
      };
      for (const id of rows[g]) {
        if (used.has(id)) continue;
        // Raccogli l'intero cluster di matrimoni (componente connessa via coniugi)
        const cluster = []; const stack = [id]; const seen = new Set([id]);
        while (stack.length) { const x = stack.pop(); cluster.push(x); for (const s of spAdj[x]) if (!seen.has(s)) { seen.add(s); stack.push(s); } }
        cluster.forEach((m) => used.add(m));
        let members = orderCluster(cluster);
        if (members.length === 2) members = (byId[members[1]].sex !== "F" && byId[members[0]].sex === "F") ? members : (byId[members[0]].sex === "F" && byId[members[1]].sex !== "F" ? [members[1], members[0]] : members);
        const birthSize = (idm) => (childFam[idm] ? childFam[idm].children.filter((c) => byId[c]).length : 0);
        let primary = members[0];
        for (const m of members) if (birthSize(m) > birthSize(primary)) primary = m;
        const u = { members, g, primary };
        units.push(u); members.forEach((m) => (unitOf[m] = u));
      }
      rowUnits[g] = units;
    }

    // --- 3) Riduzione incroci (baricentro su unità) ---
    const reindex = (g) => rowUnits[g].forEach((u, i) => (u._i = i));
    for (let g = 0; g <= maxGen; g++) reindex(g);
    // connUp usa solo il membro primario: tiene insieme i fratelli.
    const connUp = (u) => { const a = []; for (const p of parentMap[u.primary]) { const pu = unitOf[p]; if (pu && pu.g === u.g - 1) a.push(pu._i); } return a; };
    const connDown = (u) => { const a = []; for (const m of u.members) for (const c of childMap[m]) { const cu = unitOf[c]; if (cu && cu.g === u.g + 1) a.push(cu._i); } return a; };
    const avg = (a) => a.reduce((x, y) => x + y, 0) / a.length;
    for (let iter = 0; iter < 12; iter++) {
      for (let g = 1; g <= maxGen; g++) {
        for (const u of rowUnits[g]) { const c = connUp(u); u._k = c.length ? avg(c) : u._i; }
        rowUnits[g].sort((a, b) => a._k - b._k); reindex(g);
      }
      for (let g = maxGen - 1; g >= 0; g--) {
        for (const u of rowUnits[g]) { const c = connDown(u); u._k = c.length ? avg(c) : u._i; }
        rowUnits[g].sort((a, b) => a._k - b._k); reindex(g);
      }
    }

    // --- 4) Coordinate X ---
    const unitWidth = (u) => u.members.length * CARD_W + (u.members.length - 1) * COUPLE_GAP;
    const unitCenter = (u) => u._x + unitWidth(u) / 2;
    for (let g = 0; g <= maxGen; g++) { let x = 0; for (const u of rowUnits[g]) { u._x = x; x += unitWidth(u) + H_GAP; } }

    const centersUp = (u) => { const a = []; for (const p of parentMap[u.primary]) { const pu = unitOf[p]; if (pu && pu.g === u.g - 1) a.push(unitCenter(pu)); } return a.length ? avg(a) : null; };
    const centersDown = (u) => { const a = []; for (const m of u.members) for (const c of childMap[m]) { const cu = unitOf[c]; if (cu && cu.g === u.g + 1) a.push(unitCenter(cu)); } return a.length ? avg(a) : null; };

    // Posiziona la riga il più vicino possibile alle posizioni desiderate (in u._x)
    // mantenendo l'ordine e le distanze minime. Usa l'algoritmo PAVA (regressione
    // isotonica): è ottimo, O(n) e — soprattutto — non diverge mai.
    function resolveRow(g) {
      const us = rowUnits[g];
      const n = us.length;
      if (!n) return;
      const w = us.map(unitWidth);
      const S = new Array(n); S[0] = 0;
      for (let i = 1; i < n; i++) S[i] = S[i - 1] + (w[i - 1] / 2 + H_GAP + w[i] / 2);
      // target del centro trasformato per renderlo un problema "non decrescente"
      const t = us.map((u, i) => (u._x + w[i] / 2) - S[i]);
      const blocks = []; // {v: valore, c: quanti punti}
      for (let i = 0; i < n; i++) {
        let nb = { v: t[i], c: 1 };
        while (blocks.length && blocks[blocks.length - 1].v >= nb.v) {
          const pb = blocks.pop();
          nb = { v: (pb.v * pb.c + nb.v * nb.c) / (pb.c + nb.c), c: pb.c + nb.c };
        }
        blocks.push(nb);
      }
      let i = 0;
      for (const b of blocks) for (let j = 0; j < b.c; j++) { const center = b.v + S[i]; us[i]._x = center - w[i] / 2; i++; }
    }

    // Riserva di spazio ricorsiva (stile Reingold–Tilford sull'albero delle coppie):
    // ogni coppia riserva una banda per i suoi discendenti, così i sottoalberi non
    // si intrecciano mai e i collegamenti restano corti e locali (come MyHeritage).
    // Figli "primari": solo le unità di cui QUESTA coppia è il genitore del membro
    // di sangue dominante. Così l'albero di riserva è un vero albero (ogni unità ha
    // un solo genitore) e nessuno viene rivendicato due volte / stirato.
    const childUnitsOf = (u) => {
      const seen = new Set(), res = [];
      for (const m of u.members) for (const c of childMap[m]) {
        const cu = unitOf[c];
        if (cu && cu.g > u.g && !seen.has(cu) && parentMap[cu.primary].includes(m)) { seen.add(cu); res.push(cu); }
      }
      res.sort((a, b) => a._i - b._i);
      return res;
    };
    // Tutti i figli (anche quelli "acquisiti" tramite il coniuge): serve per
    // posizionare gli antenati acquisiti vicino ai loro discendenti.
    const childUnitsAll = (u) => {
      const seen = new Set(), res = [];
      for (const m of u.members) for (const c of childMap[m]) {
        const cu = unitOf[c];
        if (cu && cu.g > u.g && !seen.has(cu)) { seen.add(cu); res.push(cu); }
      }
      return res;
    };
    let nextFree = 0;
    const placedU = new Set();
    function placeUnit(u) {
      if (placedU.has(u)) return u._cx;
      placedU.add(u);
      const kids = childUnitsOf(u);
      kids.filter((cu) => !placedU.has(cu)).forEach(placeUnit);
      // Centra sui figli primari; se non ne ha (coppia di soli antenati acquisiti),
      // ripiega sul figlio acquisito così l'antenato sta sopra il discendente.
      const centerKids = kids.length ? kids : childUnitsAll(u);
      const cxs = centerKids.map((cu) => cu._cx).filter((x) => x != null);
      if (cxs.length) {
        u._cx = (Math.min(...cxs) + Math.max(...cxs)) / 2;
      } else {
        u._cx = nextFree + unitWidth(u) / 2;
        nextFree += unitWidth(u) + H_GAP;
      }
      return u._cx;
    }
    const descCount = (u, seen) => { if (seen.has(u)) return 0; seen.add(u); let n = 1; for (const cu of childUnitsOf(u)) n += descCount(cu, seen); return n; };
    rowUnits[0].slice().sort((a, b) => descCount(b, new Set()) - descCount(a, new Set())).forEach(placeUnit);
    for (let g = 0; g <= maxGen; g++) for (const u of rowUnits[g]) if (!placedU.has(u)) placeUnit(u);
    for (let g = 0; g <= maxGen; g++) for (const u of rowUnits[g]) u._x = u._cx - unitWidth(u) / 2;
    // L'ordine dell'array di riga deve rispecchiare l'ordine spaziale prodotto dalla
    // riserva, altrimenti il PAVA (che assume l'array già ordinato) scombinerebbe tutto.
    for (let g = 0; g <= maxGen; g++) { rowUnits[g].sort((a, b) => a._x - b._x); reindex(g); }
    for (let g = 0; g <= maxGen; g++) resolveRow(g);

    // Rifinitura leggera: pochi passaggi per allineare meglio genitori e figli,
    // partendo già da una disposizione pulita (PAVA garantisce niente sovrapposizioni).
    for (let iter = 0; iter < SETTLE_ITERS; iter++) {
      for (let g = maxGen - 1; g >= 0; g--) { for (const u of rowUnits[g]) { const t = centersDown(u); if (t != null) u._x = t - unitWidth(u) / 2; } resolveRow(g); }
      for (let g = 1; g <= maxGen; g++) { for (const u of rowUnits[g]) { const t = centersUp(u); if (t != null) u._x = t - unitWidth(u) / 2; } resolveRow(g); }
    }

    // --- Posizioni finali ---
    const pos = {};
    for (let g = 0; g <= maxGen; g++) {
      const y = g * V_GAP;
      for (const u of rowUnits[g]) { let x = u._x; for (const m of u.members) { pos[m] = { x, y }; x += CARD_W + COUPLE_GAP; } }
    }

    // In una coppia, metti il "figlio di sangue" dal lato dei propri genitori (verso
    // l'interno, cioè verso i fratelli). Così due coppie di fratelli finiscono coi
    // fratelli ADIACENTI al centro e i coniugi all'esterno: il binario genitore→figli
    // resta corto e non passa più sopra i coniugi in mezzo (come MyHeritage).
    // Vale anche se solo UNO dei due coniugi ha i genitori visibili.
    const parentCenterX = (m) => {
      const a = [];
      for (const p of parentMap[m]) if (pos[p] && gen[p] === gen[m] - 1) a.push(pos[p].x + CARD_W / 2);
      return a.length ? avg(a) : null;
    };
    for (let g = 0; g <= maxGen; g++) for (const u of rowUnits[g]) {
      if (u.members.length !== 2) continue;
      const [a, b] = u.members;
      const pa = parentCenterX(a), pb = parentCenterX(b);
      if (pa == null && pb == null) continue;
      const aLeft = pos[a].x < pos[b].x;
      const mid = (pos[a].x + pos[b].x) / 2 + CARD_W / 2;
      let wantALeft;
      if (pa != null && pb != null) wantALeft = pa <= pb;         // ciascuno verso il proprio genitore
      else if (pa != null) wantALeft = pa <= mid;                 // solo a ha genitori: va verso di loro
      else wantALeft = pb > mid;                                  // solo b ha genitori: b verso i suoi
      if (wantALeft !== aLeft) { const t = pos[a].x; pos[a].x = pos[b].x; pos[b].x = t; }
    }

    // Normalizza origine
    let minX = Infinity, minY = Infinity, maxX = 0, maxY = 0;
    for (const id in pos) { minX = Math.min(minX, pos[id].x); minY = Math.min(minY, pos[id].y); }
    if (!isFinite(minX)) { minX = 0; minY = 0; }
    for (const id in pos) { pos[id].x -= minX; pos[id].y -= minY; }
    for (const id in pos) { maxX = Math.max(maxX, pos[id].x + CARD_W); maxY = Math.max(maxY, pos[id].y + CARD_H); }

    // --- Connettori SVG ---
    const segs = [];
    const labels = []; // etichette sullo sfondo (es. anno di matrimonio tra i coniugi)
    const buses = []; // un "binario" orizzontale per famiglia (genitori -> figli)
    // Il "binario" orizzontale dei figli sta sopra la loro riga: se resta troppo
    // vicino alle carte (es. 12px) il trattino verticale che entra nella carta si vede
    // appena e il collegamento genitori -> figlio sembra mancare. Lo alziamo (max 40px)
    // lasciando però spazio a tutte le corsie, così binari vicini restano a quote diverse.
    const BUS_LIFT = 40;
    for (const fam of families) {
      const parents = [fam.husb, fam.wife].filter((x) => x && pos[x]);
      const kids = fam.children.filter((c) => pos[c]);
      if (!parents.length || !kids.length && parents.length < 2) continue;
      let midX, bottomY, startY; // startY: da dove parte visivamente la linea verso i figli
      const childCentersAll = kids.length ? kids.map((c) => pos[c].x + CARD_W / 2) : [];
      const childMean = childCentersAll.length ? childCentersAll.reduce((a, b) => a + b, 0) / childCentersAll.length : null;
      if (parents.length === 2 && Math.abs(pos[parents[0]].y - pos[parents[1]].y) < 4) {
        const a = pos[parents[0]], b = pos[parents[1]];
        const lp = a.x < b.x ? a : b, rp = a.x < b.x ? b : a;
        const adjacent = rp.x - (lp.x + CARD_W) < 60; // coniugi affiancati (coppia normale)
        if (adjacent) {
          segs.push({ x1: lp.x + CARD_W, y1: lp.y + CARD_H / 2, x2: rp.x, y2: rp.y + CARD_H / 2 });
          midX = (lp.x + CARD_W + rp.x) / 2; bottomY = lp.y + CARD_H;
          startY = lp.y + CARD_H / 2; // parte dal collegamento tra i coniugi: niente vuoto tra le due carte
          const my = yearOf(fam.marriageDate);
          if (my != null) labels.push({ x: midX, y: lp.y + CARD_H / 2, text: String(my) });
        } else {
          // Coppia "spezzata" (es. matrimonio multiplo): niente linea orizzontale lunga.
          // Aggancio i figli al genitore più vicino a loro.
          const pick = childMean == null ? a : [a, b].reduce((u, v) => Math.abs((v.x + CARD_W / 2) - childMean) < Math.abs((u.x + CARD_W / 2) - childMean) ? v : u);
          midX = pick.x + CARD_W / 2; bottomY = pick.y + CARD_H; startY = bottomY;
        }
      } else {
        midX = pos[parents[0]].x + CARD_W / 2; bottomY = pos[parents[0]].y + CARD_H; startY = bottomY;
      }
      if (!kids.length) continue;
      const childTop = Math.min(...kids.map((c) => pos[c].y));
      const centers = childCentersAll;
      buses.push({ kids, midX, bottomY, startY, childTop, x1: Math.min(midX, ...centers), x2: Math.max(midX, ...centers) });
    }

    // Ogni famiglia ha la sua CORSIA: famiglie che scendono nella stessa riga e sono
    // orizzontalmente vicine ricevono altezze diverse, così i binari di fratelli di
    // famiglie diverse non si fondono mai in un'unica linea continua.
    const groups = {};
    for (const b of buses) { const k = Math.round(b.childTop); (groups[k] = groups[k] || []).push(b); }
    for (const k in groups) {
      const gs = groups[k].sort((a, b) => a.x1 - b.x1);
      const laneEnd = []; // per ogni corsia, l'ultima x occupata
      // Due famiglie condividono la stessa altezza solo se molto distanti (>400px):
      // così due binari vicini non vengono mai percepiti come un'unica linea.
      for (const b of gs) {
        let lane = laneEnd.findIndex((e) => b.x1 > e + 400);
        if (lane === -1) { lane = laneEnd.length; laneEnd.push(b.x2); }
        else laneEnd[lane] = b.x2;
        b.lane = lane;
      }
      const lanes = laneEnd.length;
      for (const b of gs) {
        const gap = b.childTop - b.bottomY;
        const step = Math.min(12, Math.max(7, (gap - 18) / Math.max(1, lanes - 1)));
        const lift = Math.min(BUS_LIFT, Math.max(12, gap - 8 - (lanes - 1) * step));
        b.busY = Math.max(b.bottomY + 8, b.childTop - lift - b.lane * step);
      }
    }
    for (const b of buses) {
      segs.push({ x1: b.midX, y1: b.startY, x2: b.midX, y2: b.busY });
      segs.push({ x1: b.x1, y1: b.busY, x2: b.x2, y2: b.busY });
      for (const c of b.kids) {
        const cx = pos[c].x + CARD_W / 2;
        segs.push({ x1: cx, y1: b.busY, x2: cx, y2: pos[c].y });
      }
    }
    const labelsSvg = labels.map((l) =>
      `<text class="marriage-label" x="${l.x.toFixed(1)}" y="${(l.y - 3).toFixed(1)}" text-anchor="middle">${l.text}</text>`
    ).join("");
    const linksSvg = segs.map((s) =>
      `<line x1="${s.x1.toFixed(1)}" y1="${s.y1.toFixed(1)}" x2="${s.x2.toFixed(1)}" y2="${s.y2.toFixed(1)}" stroke="#9aa7b2" stroke-width="2" stroke-linecap="round"/>`
    ).join("") + labelsSvg;

    return { pos, segs, linksSvg, width: maxX, height: maxY };
  }

  // ============================================================ RENDER
  let lastLayout = null;
  let currentClash = {}; // id -> { famId, chosen:bool }  (coppie in conflitto, per render)
  let currentView = { visible: null, branch: {}, g: null }; // stato vista per il render corrente

  // Precalcola, una volta per render, chi è in una coppia "in conflitto" e quale lato è scelto
  function computeClashMap() {
    const g = buildGraph();
    const map = {};
    for (const f of state.families) {
      if (f.husb && f.wife && g.byId[f.husb] && g.byId[f.wife] && g.parent[f.husb].length && g.parent[f.wife].length) {
        const ch = (lineageChoice[f.id] || "H") === "H" ? f.husb : f.wife;
        if (!map[f.husb]) map[f.husb] = { famId: f.id, chosen: ch === f.husb };
        if (!map[f.wife]) map[f.wife] = { famId: f.id, chosen: ch === f.wife };
      }
    }
    return map;
  }

  function render(animate) {
    try {
    const errBox = $("#renderError"); if (errBox) errBox.hidden = true;
    if (pathMode) exitPathMode();
    // Posizioni precedenti (per l'animazione FLIP)
    const oldPos = {};
    if (animate) cardsEl.querySelectorAll(".card").forEach((el) => { oldPos[el.dataset.id] = { x: parseFloat(el.style.left), y: parseFloat(el.style.top) }; });

    cardsEl.innerHTML = "";
    currentClash = computeClashMap();
    currentView = computeView();
    const isRootsIndex = viewState.mode === "all";
    const layout = isRootsIndex ? computeRootsLayout() : computeLayout();
    lastLayout = layout;
    $("#emptyHint").hidden = state.persons.length > 0;
    const pad = 60;
    linksEl.setAttribute("width", layout.width + pad);
    linksEl.setAttribute("height", layout.height + pad);
    linksEl.innerHTML = layout.linksSvg;
    for (const p of state.persons) {
      const pp = layout.pos[p.id];
      if (!pp) continue;
      cardsEl.appendChild(isRootsIndex ? buildRootCard(p, pp, layout.countsById[p.id] || 0) : buildCard(p, pp));
    }
    worldEl.style.width = (layout.width + pad) + "px";
    worldEl.style.height = (layout.height + pad) + "px";
    applyTransform();
    drawMinimap();
    updateViewChrome();

    if (animate) {
      linksEl.style.opacity = "0";
      requestAnimationFrame(() => {
        cardsEl.querySelectorAll(".card").forEach((el) => {
          const o = oldPos[el.dataset.id];
          if (o) {
            const nx = parseFloat(el.style.left), ny = parseFloat(el.style.top);
            el.style.transition = "none";
            el.style.transform = `translate(${o.x - nx}px, ${o.y - ny}px)`;
            requestAnimationFrame(() => {
              el.style.transition = "transform .45s cubic-bezier(.4,.1,.2,1)";
              el.style.transform = "";
              el.addEventListener("transitionend", () => { el.style.transition = ""; el.style.transform = ""; }, { once: true });
            });
          } else {
            el.classList.add("card-enter");
            requestAnimationFrame(() => el.classList.remove("card-enter"));
          }
        });
        setTimeout(() => { linksEl.style.opacity = "1"; }, 200);
      });
    } else {
      linksEl.style.opacity = "1";
    }
    } catch (err) {
      handleRenderError(err);
    }
  }

  function handleRenderError(err) {
    try { console.error("Errore nel disegno dell'albero", err); } catch (_) {}
    try { cardsEl.innerHTML = ""; linksEl.innerHTML = ""; } catch (_) {}
    try { const cv = document.getElementById("minimapCanvas"); if (cv) cv.getContext("2d").clearRect(0, 0, cv.width, cv.height); } catch (_) {}
    const box = document.getElementById("renderError"); if (box) box.hidden = false;
  }

  // Confronto robusto nome/cognome: nel documento i nomi possono contenere
  // virgolette o secondi nomi (es. Carlo "Mario" Caroti Ghelli).
  function hasName(p, first, last) {
    const firstToken = norm(p.first || "").split(/\s+/)[0].replace(/[^a-z]/g, "");
    return firstToken === first && norm(p.last || "") === last;
  }

  // Punto di partenza / ritorno (🏠, ◎, "Torna all'inizio").
  function homeId() {
    return pickDefaultFocus();
  }

  // 🏠 Home: riporta al punto di partenza da qualunque punto ci si sia persi,
  // ristabilendo la vista "Famiglia" con la finestra standard (2 generazioni su).
  function goHome() {
    const id = homeId();
    if (!id) return;
    viewState.mode = "family";
    viewState.focusId = id;
    viewState.upGens = 2; viewState.downGens = 2;
    viewState.expUp = {}; viewState.expDown = {}; viewState.colUp = {}; viewState.colDown = {};
    saveViewState();
    render(true);
    // Stessa inquadratura della prima apertura: zoom standard e persona al centro,
    // qualunque zoom/posizione si fosse lasciato.
    view.scale = 0.9;
    setTimeout(() => centerOnPerson(id, true), 30);
    updateViewChrome();
  }

  // Carta dell'indice dei capostipiti: clic = scheda di sola lettura (come ovunque).
  function buildRootCard(p, pos, count) {
    const el = document.createElement("div");
    el.className = "card root-card " + (p.sex === "M" ? "male" : p.sex === "F" ? "female" : "unknown");
    el.style.left = pos.x + "px"; el.style.top = pos.y + "px";
    el.dataset.id = p.id;
    if (p.id === detailId) el.classList.add("is-selected");
    const dates = formatDates(p);
    const st = lifeStatus(p);
    el.dataset.status = st.key;
    const avatar = p.photo
      ? `<div class="avatar" style="background-image:url('${p.photo}')"></div>`
      : `<div class="avatar initials">${escapeHtml(personInitials(p))}</div>`;
    count = count || 0;
    const nm = fullName(p), fs = nameFontSize(nm);
    if (statusClass(p)) el.classList.add("deceased");
    el.innerHTML = `${avatar}
      <div class="info">
        <div class="name" style="font-size:${fs}px">${escapeHtml(nm)}</div>
        ${dates ? `<div class="dates">${escapeHtml(dates)}</div>` : ""}
        ${placeMarkup(p)}
      </div>
      ${statusMarkup(p)}
      <span class="info-card" data-tip="Scheda" title="Apri scheda" role="button" tabindex="0" aria-label="Apri scheda">ℹ</span>
      <span class="edit-pencil" data-tip="Modifica" title="Modifica" role="button" tabindex="0" aria-label="Modifica persona">✎</span>
      ${count > 0 ? `<span class="root-count" title="${count} ${count === 1 ? "discendente registrato" : "discendenti registrati"}">${count}</span>` : ""}`;
    el.querySelector(".info-card").addEventListener("click", (e) => { e.stopPropagation(); clearTimeout(el._ct); openDetail(p.id); });
    el.querySelector(".edit-pencil").addEventListener("click", (e) => { e.stopPropagation(); clearTimeout(el._ct); openEditor(p.id); });
    el.addEventListener("click", (e) => {
      e.stopPropagation();
      if (selectMode) { toggleSelect(p.id); return; }
      if (pathMode) { selectForPath(p.id); return; }
      clearTimeout(el._ct);
      el._ct = setTimeout(() => focusFamily(p.id), 220);
    });
    el.addEventListener("dblclick", (e) => { e.stopPropagation(); clearTimeout(el._ct); if (selectMode || pathMode) return; centerOnPerson(p.id, true); });
    return el;
  }

  function buildCard(p, pos) {
    const focusMode = viewState.mode !== "all";
    const info = currentView.branch[p.id] || null;
    const el = document.createElement("div");
    el.className = "card " + (p.sex === "M" ? "male" : p.sex === "F" ? "female" : "unknown");
    if (focusMode && p.id === viewState.focusId) el.classList.add("is-focus");
    if (p.id === detailId) el.classList.add("is-selected");
    el.style.left = pos.x + "px"; el.style.top = pos.y + "px";
    el.dataset.id = p.id;
    const dates = formatDates(p);
    const st = lifeStatus(p);
    el.dataset.status = st.key;
    const avatar = p.photo
      ? `<div class="avatar" style="background-image:url('${p.photo}')"></div>`
      : `<div class="avatar initials">${escapeHtml(personInitials(p))}</div>`;
    const nm = fullName(p), fs = nameFontSize(nm);
    if (statusClass(p)) el.classList.add("deceased");
    el.innerHTML = `${avatar}
      <div class="info">
        <div class="name" style="font-size:${fs}px">${escapeHtml(nm)}</div>
        ${dates ? `<div class="dates">${escapeHtml(dates)}</div>` : ""}
        ${placeMarkup(p)}
      </div>
      ${statusMarkup(p)}
      <span class="info-card" data-tip="Scheda" title="Apri scheda" role="button" tabindex="0" aria-label="Apri scheda">ℹ</span>
      <span class="edit-pencil" data-tip="Modifica" title="Modifica" role="button" tabindex="0" aria-label="Modifica persona">✎</span>`;

    el.querySelector(".info-card").addEventListener("click", (e) => { e.stopPropagation(); clearTimeout(el._ct); openDetail(p.id); });
    el.querySelector(".edit-pencil").addEventListener("click", (e) => { e.stopPropagation(); clearTimeout(el._ct); openEditor(p.id); });

    // Clic = famiglia della persona in Discendenti; ℹ = scheda; matita = modifica.
    el.addEventListener("click", (e) => {
      e.stopPropagation();
      if (selectMode) { toggleSelect(p.id); return; }
      if (pathMode) { selectForPath(p.id); return; }
      clearTimeout(el._ct);
      el._ct = setTimeout(() => focusFamily(p.id), 220);
    });
    el.addEventListener("dblclick", (e) => { e.stopPropagation(); clearTimeout(el._ct); if (selectMode || pathMode) return; centerOnPerson(p.id, true); });

    // Evidenzia la linea diretta focus <-> questa persona al passaggio del mouse
    if (focusMode && !selectMode && !pathMode) {
      el.addEventListener("mouseenter", () => highlightLineage(p.id));
      el.addEventListener("mouseleave", clearLineageHighlight);
    }

    // Selezione multipla
    if (selectMode) {
      el.classList.add("selectable");
      if (selected.has(p.id)) {
        el.classList.add("selected");
        const c = document.createElement("span"); c.className = "sel-check"; c.textContent = "✓"; el.appendChild(c);
      }
    }

    if (focusMode && info) {
      // Frecce sulla FRONTIERA: espandi dove ci sono parenti nascosti; comprimi solo
      // ciò che è stato espanso (come MyHeritage), niente "–" inutili sui nodi interni.
      const upExpand = !info.upShown && info.hasUp;
      const upCollapse = info.upShown && viewState.expUp[p.id];
      if (upExpand || upCollapse) el.appendChild(makeBranchArrow(p.id, "up", info, upExpand));
      if (info.hasDown) el.appendChild(makeDownToggle(p.id, info, !!viewState.colDown[p.id]));
    } else if (!focusMode) {
      // 'all': comportamento storico — aggiungi figlio (sotto) + scelta linea M/F (sopra)
      const add = document.createElement("div");
      add.className = "add-btn card-child add-bottom"; add.textContent = "+"; add.title = "Aggiungi figlio/a";
      add.addEventListener("click", (e) => { e.stopPropagation(); addChildTo(p.id); });
      el.appendChild(add);
      const ci = currentClash[p.id];
      if (ci) {
        const tog = document.createElement("div");
        tog.className = "collapse-btn card-child line-top" + (ci.chosen ? "" : " collapsed");
        tog.textContent = ci.chosen ? "–" : "+";
        tog.title = ci.chosen ? `Nascondi la linea di ${fullName(p)}` : `Mostra la linea di ${fullName(p)} (nasconde quella del coniuge)`;
        tog.addEventListener("click", (e) => { e.stopPropagation(); toggleLineage(p.id); });
        el.appendChild(tog);
      }
    }
    return el;
  }

  function makeBranchArrow(id, dir, info, expand) {
    const hidden = dir === "up" ? info.hiddenUp : info.hiddenDown;
    const b = document.createElement("div");
    b.className = `branch-arrow card-child ${dir}` + (expand ? "" : " open");
    b.textContent = expand ? (hidden > 0 ? "+" + hidden : "+") : "–";
    b.title = expand
      ? (dir === "up" ? `Mostra ascendenti${hidden ? " (" + hidden + ")" : ""}` : `Mostra discendenti${hidden ? " (" + hidden + ")" : ""}`)
      : (dir === "up" ? "Nascondi ascendenti" : "Nascondi discendenti");
    b.addEventListener("click", (e) => { e.stopPropagation(); toggleBranch(id, dir); });
    return b;
  }

  // Pulsante per comprimere/espandere l'intero ramo discendente di una persona.
  function makeDownToggle(id, info, collapsed) {
    const b = document.createElement("div");
    b.className = `branch-arrow card-child down` + (collapsed ? "" : " open");
    const n = info.hiddenDown || 0;
    b.textContent = collapsed ? (n > 0 ? "+" + n : "+") : "–";
    b.title = collapsed ? `Mostra discendenti (${n} nascosti)` : "Nascondi discendenti";
    b.addEventListener("click", (e) => {
      e.stopPropagation();
      if (viewState.colDown[id]) delete viewState.colDown[id];
      else viewState.colDown[id] = true;
      saveViewState(); render(true);
    });
    return b;
  }

  // Evidenziazione della linea diretta tra il focus e una persona (solo carte visibili)
  function highlightLineage(id) {
    if (!currentView.g || !viewState.focusId || id === viewState.focusId) return;
    const path = shortestVisiblePath(viewState.focusId, id);
    if (!path) return;
    const set = new Set(path);
    cardsEl.querySelectorAll(".card").forEach((el) => el.classList.toggle("lineage-hi", set.has(el.dataset.id)));
  }
  function clearLineageHighlight() { cardsEl.querySelectorAll(".card.lineage-hi").forEach((el) => el.classList.remove("lineage-hi")); }
  function shortestVisiblePath(a, b) {
    const g = currentView.g || buildGraph();
    const vis = currentView.visible;
    const ok = (x) => !vis || vis.has(x);
    const prev = { [a]: null }; const q = [a];
    while (q.length) {
      const n = q.shift();
      if (n === b) break;
      for (const m of [...g.parent[n], ...g.child[n], ...g.spouse[n]]) if (ok(m) && !(m in prev)) { prev[m] = n; q.push(m); }
    }
    if (!(b in prev)) return null;
    const path = []; let c = b; while (c != null) { path.push(c); c = prev[c]; }
    return path;
  }

  function formatDates(p) {
    const b = p.birth || "", d = p.death || "";
    if (!b && !d) return "";
    if (b && d) return `${shortYear(b)}–${shortYear(d)}${ageInfo(p) ? ` · ${ageText(p, true, true)}` : ""}`;
    if (b) {
      const st = lifeStatus(p);
      return st.key === "living" && st.age
        ? `n. ${shortYear(b)} · ${ageText(p, true, true)}`
        : `n. ${shortYear(b)}`;
    }
    return `† ${shortYear(d)}`;
  }
  function shortYear(s) { const m = String(s).match(/\d{3,4}/); return m ? m[0] : s; }
  // Sulle carte il luogo si accorcia alla città (il titolo mostra il luogo completo),
  // così non viene mai troncato a metà parola dal bordo.
  function shortPlace(s) { return String(s || "").trim().split(",")[0].trim(); }

  // ============================================================ PAN & ZOOM
  function updateZoomLabel() {
    const el = document.getElementById("zoomPct");
    if (el) el.textContent = Math.round(view.scale * 100) + "%";
  }
  function applyTransform() {
    worldEl.style.transform = `translate(${view.x}px, ${view.y}px) scale(${view.scale})`;
    updateZoomLabel();
  }

  function setupPanZoom() {
    let drag = false, sx = 0, sy = 0, ox = 0, oy = 0;
    viewportEl.addEventListener("mousedown", (e) => {
      if (e.target.closest(".card, .add-btn, .zoom-ctl, .minimap, .legend")) return;
      drag = true; sx = e.clientX; sy = e.clientY; ox = view.x; oy = view.y;
      viewportEl.classList.add("panning");
    });
    window.addEventListener("mousemove", (e) => {
      if (!drag) return;
      view.x = ox + (e.clientX - sx); view.y = oy + (e.clientY - sy);
      applyTransform();
    });
    window.addEventListener("mouseup", () => { if (drag) { drag = false; viewportEl.classList.remove("panning"); saveView(); } });

    // Doppio clic (o doppio tocco) sullo sfondo = adatta l'albero allo schermo
    // (sostituisce il vecchio pulsante "Adatta").
    const isBackground = (t) => !t.closest(".card, .add-btn, .collapse-btn, .branch-arrow, .zoom-ctl, .minimap, .legend, .empty-hint");
    viewportEl.addEventListener("dblclick", (e) => { if (isBackground(e.target)) fitToScreen(true); });
    let lastTap = 0;
    viewportEl.addEventListener("touchend", (e) => {
      if (e.touches.length || e.changedTouches.length !== 1 || !isBackground(e.target)) return;
      const now = Date.now();
      if (now - lastTap < 320) { fitToScreen(true); lastTap = 0; } else lastTap = now;
    });
    viewportEl.addEventListener("wheel", (e) => {
      e.preventDefault();
      const r = viewportEl.getBoundingClientRect();
      zoomAt(e.clientX - r.left, e.clientY - r.top, e.deltaY < 0 ? 1.1 : 1 / 1.1);
    }, { passive: false });

    // --- Touch (telefono/tablet): 1 dito = sposta, 2 dita = pizzica per lo zoom ---
    let tPan = null, tPinch = null;
    const tDist = (e) => Math.hypot(e.touches[0].clientX - e.touches[1].clientX, e.touches[0].clientY - e.touches[1].clientY);
    viewportEl.addEventListener("touchstart", (e) => {
      if (e.touches.length === 1) {
        if (e.target.closest(".card, .add-btn, .collapse-btn, .branch-arrow, .zoom-ctl, .minimap, .legend")) return;
        tPan = { sx: e.touches[0].clientX, sy: e.touches[0].clientY, ox: view.x, oy: view.y };
      } else if (e.touches.length === 2) {
        tPan = null;
        tPinch = { d0: tDist(e), s0: view.scale };
        e.preventDefault();
      }
    }, { passive: false });
    viewportEl.addEventListener("touchmove", (e) => {
      if (tPinch && e.touches.length === 2) {
        e.preventDefault();
        const r = viewportEl.getBoundingClientRect();
        const mx = (e.touches[0].clientX + e.touches[1].clientX) / 2 - r.left;
        const my = (e.touches[0].clientY + e.touches[1].clientY) / 2 - r.top;
        const target = Math.min(2.5, Math.max(0.1, tPinch.s0 * tDist(e) / tPinch.d0));
        const k = target / view.scale;
        view.x = mx - (mx - view.x) * k;
        view.y = my - (my - view.y) * k;
        view.scale = target;
        applyTransform();
      } else if (tPan && e.touches.length === 1) {
        e.preventDefault();
        view.x = tPan.ox + (e.touches[0].clientX - tPan.sx);
        view.y = tPan.oy + (e.touches[0].clientY - tPan.sy);
        applyTransform();
      }
    }, { passive: false });
    viewportEl.addEventListener("touchend", (e) => {
      if (e.touches.length === 0) { if (tPan || tPinch) saveView(); tPan = null; tPinch = null; }
      else if (e.touches.length === 1 && tPinch) {
        tPinch = null;
        tPan = { sx: e.touches[0].clientX, sy: e.touches[0].clientY, ox: view.x, oy: view.y };
      }
    });
  }

  function zoomCenter(factor) { zoomAt(viewportEl.clientWidth / 2, viewportEl.clientHeight / 2, factor); }
  function zoomAt(mx, my, factor) {
    const ns = Math.min(2.5, Math.max(0.1, view.scale * factor));
    const k = ns / view.scale;
    view.x = mx - (mx - view.x) * k; view.y = my - (my - view.y) * k; view.scale = ns;
    applyTransform(); saveView();
  }

  // Vista "Tutto" iniziale: zoom leggibile con scorrimento (non l'intera griglia
  // rimpicciolita). Il pulsante ⤢ resta per vedere tutto insieme.
  function startAllView(animate) {
    view.scale = 0.8;
    view.x = 24; view.y = 72;
    if (animate) animateWorld();
    applyTransform(); saveView(); drawMinimap(); updateZoomLabel();
  }

  function fitToScreen(animate, minScale) {
    if (!lastLayout) return;
    const pos = lastLayout.pos || {};
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const id in pos) {
      const p = pos[id]; if (!p) continue;
      minX = Math.min(minX, p.x); minY = Math.min(minY, p.y);
      maxX = Math.max(maxX, p.x + CARD_W); maxY = Math.max(maxY, p.y + CARD_H);
    }
    if (!isFinite(minX) || maxX <= minX) { drawMinimap(); return; }
    const w = maxX - minX, h = maxY - minY;
    const vw = viewportEl.clientWidth, vh = viewportEl.clientHeight;
    // Margini per non finire sotto header, hint, legenda o minimappa.
    const topInset = 56, leftInset = 16, bottomInset = 20, rightInset = 16;
    const mm = document.getElementById("minimap");
    const mmVisible = !!(mm && !mm.classList.contains("collapsed") && getComputedStyle(mm).display !== "none");
    const lg = document.getElementById("legend");
    const lgVisible = !!(lg && !lg.classList.contains("collapsed"));
    const mmW = mmVisible ? (mm.offsetWidth + 24) : 0;
    const lgH = lgVisible ? (lg.offsetHeight + 24) : 0;
    const panelW = document.body.classList.contains("panel-open") ? Math.min(420, vw * 0.92) + 16 : 0;
    const extraR = Math.max(mmW, panelW);
    // Riserva sempre una striscia in basso per i pulsanti chiusi Legenda/Mappa.
    const extraB = Math.max(lgH, mmVisible ? 100 : 0, 48);
    const availW = Math.max(120, vw - leftInset - rightInset - extraR);
    const availH = Math.max(120, vh - topInset - bottomInset - extraB);
    const fitScale = Math.min(availW / w, availH / h, 1.6);
    view.scale = Math.max(minScale || 0.05, fitScale);
    view.x = leftInset + (availW - w * view.scale) / 2 - minX * view.scale;
    view.y = topInset + (availH - h * view.scale) / 2 - minY * view.scale;
    if (animate) animateWorld();
    applyTransform(); saveView(); drawMinimap(); updateZoomLabel();
  }

  // ============================================================ MINIMAPPA
  function drawMinimap() {
    const cv = document.getElementById("minimapCanvas");
    if (!cv || !lastLayout || !lastLayout.width) return;
    const W = cv.width, H = cv.height, ctx = cv.getContext("2d");
    ctx.clearRect(0, 0, W, H);
    const dark = document.documentElement.getAttribute("data-theme") === "dark";
    const dpr = W / 136; // il canvas è disegnato a 2x per restare nitido su schermi retina
    const totalCards = Object.keys(lastLayout.pos || {}).length;
    // Con una sola carta una mappa grande sarebbe solo un rettangolo vuoto: mostra
    // un'etichetta chiara al suo posto.
    if (totalCards <= 1) {
      ctx.fillStyle = dark ? "#c2ccd6" : "#5d6b78";
      ctx.font = `600 ${13 * dpr}px sans-serif`;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(totalCards === 1 ? "1 persona" : "nessuna persona", W / 2, H / 2);
      cv._map = null;
      return;
    }
    const lw = lastLayout.width || 1, lh = lastLayout.height || 1;
    const s = Math.min((W - 8) / lw, (H - 8) / lh);
    const ox = (W - lw * s) / 2, oy = (H - lh * s) / 2;
    // Carte del mini-albero: colore distinto dallo sfondo in entrambi i temi.
    ctx.fillStyle = dark ? "#536476" : "#b9c6d2";
    ctx.strokeStyle = dark ? "#6f8296" : "#93a4b4";
    ctx.lineWidth = dpr;
    const rects = [];
    for (const id in lastLayout.pos) {
      const p = lastLayout.pos[id];
      const x = ox + p.x * s, y = oy + p.y * s, w = Math.max(3, CARD_W * s), h = Math.max(2, CARD_H * s);
      ctx.fillRect(x, y, w, h);
      ctx.strokeRect(x, y, w, h);
      rects.push({ x, y, w, h });
    }
    // Rettangolo della vista: bordo arancione ben visibile; se copre quasi tutta la
    // minimappa (es. una sola carta) niente riempimento, così non sembra un rettangolo vuoto.
    const vw = viewportEl.clientWidth, vh = viewportEl.clientHeight;
    const rx = -view.x / view.scale, ry = -view.y / view.scale;
    const x0 = ox + rx * s, y0 = oy + ry * s, x1 = x0 + (vw / view.scale) * s, y1 = y0 + (vh / view.scale) * s;
    const cx0 = Math.max(1, Math.min(W - 1, x0)), cy0 = Math.max(1, Math.min(H - 1, y0));
    const cx1 = Math.max(cx0 + 2, Math.min(W - 1, x1)), cy1 = Math.max(cy0 + 2, Math.min(H - 1, y1));
    const coverage = ((cx1 - cx0) * (cy1 - cy0)) / (W * H);
    ctx.strokeStyle = dark ? "#ffb74d" : "#f57c00";
    ctx.lineWidth = 2.5 * dpr;
    if (coverage < 0.8) {
      ctx.fillStyle = dark ? "rgba(255,183,77,.16)" : "rgba(255,122,0,.14)";
      ctx.fillRect(cx0, cy0, cx1 - cx0, cy1 - cy0);
    }
    ctx.strokeRect(cx0, cy0, cx1 - cx0, cy1 - cy0);
    cv._map = { s, ox, oy };
  }
  function minimapPan(ev) {
    const cv = document.getElementById("minimapCanvas");
    if (!cv || !cv._map) return;
    const r = cv.getBoundingClientRect();
    const { s, ox, oy } = cv._map;
    const kx = cv.width / Math.max(1, r.width), ky = cv.height / Math.max(1, r.height);
    const px = (ev.clientX - r.left) * kx, py = (ev.clientY - r.top) * ky;
    const wx = (px - ox) / s, wy = (py - oy) / s;
    view.x = viewportEl.clientWidth / 2 - wx * view.scale;
    view.y = viewportEl.clientHeight / 2 - wy * view.scale;
    animateWorld(); applyTransform(); saveView(); drawMinimap();
  }

  function updateViewChrome() {
    // La UI ha due soli pulsanti: "Discendenti" rappresenta anche Famiglia/Ascendenti.
    document.querySelectorAll("#viewModes .vm").forEach((b) => {
      const active = b.dataset.mode === "all" ? viewState.mode === "all" : viewState.mode !== "all";
      b.classList.toggle("active", active);
    });
    const lbl = document.getElementById("focusLabel");
    if (lbl) {
      if (viewState.mode === "all") {
        const n = (lastLayout && lastLayout.rootsCount) || 0;
        lbl.hidden = false;
        lbl.textContent = `🌳 ${n} capostipiti`;
      } else {
        const p = viewState.focusId && findPerson(viewState.focusId);
        const show = !!p;
        lbl.hidden = !show;
        lbl.textContent = show ? "◎ " + fullName(p) : "";
      }
    }
    const hint = document.querySelector(".hint-pan");
    if (hint) {
      const full = "Trascina per spostare · rotellina/pizzico per zoom · clic = famiglia · doppio clic = centra · ℹ = scheda";
      const short = "Clic = famiglia · doppio clic = centra · ℹ = scheda";
      hint.textContent = window.innerWidth <= 1150 ? short : full;
    }
    // Didascalia della vista: spiega criterio d'ordine e sovrapposizione dei conteggi.
    const cap = document.getElementById("viewCaption");
    if (cap) {
      if (viewState.mode === "all") {
        const n = (lastLayout && lastLayout.rootsCount) || 0;
        cap.hidden = false;
        cap.innerHTML = `Tutto l'albero · <strong>${n} capostipiti</strong>, ordinati per numero di discendenti · i conteggi dei rami si sovrappongono`;
      } else {
        const p = viewState.focusId && findPerson(viewState.focusId);
        cap.hidden = !p;
        if (p) {
          const label = viewState.mode === "descendants" ? "Discendenti" : viewState.mode === "ancestors" ? "Ascendenti" : "Famiglia";
          const count = (currentView.visible && currentView.visible.size) || Object.keys((lastLayout && lastLayout.pos) || {}).length;
          cap.innerHTML = `${label} di <strong>${escapeHtml(fullName(p))}</strong> · ${count} ${count === 1 ? "persona visibile" : "persone visibili"}`;
        }
      }
    }
  }

  // ============================================================ EDITOR
  function openEditor(id) {
    // Unico ingresso in modifica: riservato all'account autorizzato. Gli ospiti
    // possono solo leggere (scheda ℹ, albero, statistiche, esportazioni).
    if (!canEdit()) { showToast("Sola lettura: le modifiche sono riservate all'account dell'albero", 4000); return; }
    const p = findPerson(id); if (!p) return;
    closeDetail(); // la scheda di lettura e la modifica non stanno mai aperte insieme
    editingId = id; tempPhoto = p.photo || null;
    $("#editorTitle").textContent = fullName(p);
    $("#fFirst").value = p.first || ""; $("#fLast").value = p.last || "";
    $("#fSex").value = p.sex || "U";
    $("#fBirth").value = p.birth || ""; $("#fBirthPlace").value = p.birthPlace || "";
    $("#fDeath").value = p.death || ""; $("#fDeathPlace").value = p.deathPlace || "";
    $("#fNotes").value = p.notes || "";
    $("#fSourceType").value = p.sourceType || "ignota";
    $("#fSourceUrl").value = p.sourceUrl || "";
    updateSourceBadge();
    dateHelpersSync.forEach((f) => f());
    $("#fBirthHint").hidden = looksLikeValidDate(p.birth);
    $("#fDeathHint").hidden = looksLikeValidDate(p.death);
    updatePhotoPreview(); renderRelations(p);
    $("#overlay").hidden = false; $("#editor").hidden = false;
    syncPanelOffset();
  }

  function closeEditor() { $("#overlay").hidden = true; $("#editor").hidden = true; editingId = null; tempPhoto = null; syncPanelOffset(); }

  function updatePhotoPreview() {
    const el = $("#photoPreview");
    if (tempPhoto) { el.style.backgroundImage = `url('${tempPhoto}')`; el.textContent = ""; }
    else { el.style.backgroundImage = ""; el.textContent = "👤"; }
  }

  // Testo compatto per data/luogo di matrimonio, es. "💍 12 GIU 1980 · Firenze"
  function formatMarriage(f) {
    const d = (f.marriageDate || "").trim(), pl = (f.marriagePlace || "").trim();
    if (!d && !pl) return "";
    const icon = { matrimonio: "💍", fidanzamento: "💕", convivenza: "🏠", ex: "↩️" }[unionType(f)] || "💍";
    return `${icon} ${d}${d && pl ? " · " : ""}${pl}`;
  }
  // Data/luogo dell'unione: etichetta giusta per il tipo scelto.
  function unionDateLabel(f) {
    return unionType(f) === "fidanzamento" ? "fidanzamento" : unionType(f) === "convivenza" ? "convivenza" : "matrimonio";
  }

  function renderRelations(p) {
    const list = $("#relList"); list.innerHTML = "";
    const addRow = (label, kind, otherId, onRemove) => {
      const row = document.createElement("div"); row.className = "rel-item";
      const other = otherId ? findPerson(otherId) : null;
      row.innerHTML = `<span><strong>${escapeHtml(label)}</strong> <span class="rel-kind">${escapeHtml(kind)}</span></span>`;
      const btn = document.createElement("button"); btn.textContent = "Scollega";
      btn.addEventListener("click", () => { onRemove(); openEditor(p.id); });
      row.appendChild(btn);
      if (other) { row.firstChild.style.cursor = "pointer"; row.firstChild.addEventListener("click", () => { saveCurrent(true); openEditor(other.id); }); }
      list.appendChild(row);
    };
    // Riga coniuge: come addRow, ma con data/luogo di matrimonio modificabili inline
    // (servono anche per gli anniversari, vedi statistiche future).
    const addSpouseRow = (f, otherId) => {
      const other = findPerson(otherId);
      const row = document.createElement("div"); row.className = "rel-item rel-item-spouse";
      const marr = formatMarriage(f);
      const top = document.createElement("div"); top.className = "rel-item-top";
      const nameSpan = document.createElement("span");
      nameSpan.innerHTML = `<strong>${escapeHtml(fullName(other || {}))}</strong> <span class="rel-kind">${escapeHtml(unionShort(f))}</span>`;
      if (other) { nameSpan.style.cursor = "pointer"; nameSpan.addEventListener("click", () => { saveCurrent(true); openEditor(other.id); }); }
      const btnGroup = document.createElement("span");
      const marrBtn = document.createElement("button"); marrBtn.className = "rel-link-btn";
      marrBtn.textContent = marr ? "✎ data" : "+ data";
      const unlinkBtn = document.createElement("button"); unlinkBtn.textContent = "Scollega";
      unlinkBtn.addEventListener("click", () => { unlinkSpouse(f.id, p.id); openEditor(p.id); });
      btnGroup.appendChild(marrBtn); btnGroup.appendChild(unlinkBtn);
      top.appendChild(nameSpan); top.appendChild(btnGroup);
      row.appendChild(top);

      // Tipo e stato dell'unione (modificabili subito, salvati all'istante).
      const meta = document.createElement("div"); meta.className = "rel-union-meta";
      const selType = document.createElement("select");
      for (const k of Object.keys(UNION_TYPES)) { const o = document.createElement("option"); o.value = k; o.textContent = UNION_TYPES[k]; o.selected = unionType(f) === k; selType.appendChild(o); }
      const selStatus = document.createElement("select");
      for (const [k, lbl] of [["attuale", "Attuale"], ["ex", "Conclusa (ex)"]]) { const o = document.createElement("option"); o.value = k; o.textContent = lbl; o.selected = unionStatus(f) === k; selStatus.appendChild(o); }
      selStatus.disabled = unionType(f) === "ex";
      const applyUnion = () => {
        if (!ensureCanEdit()) return;
        f.type = selType.value;
        f.status = selType.value === "ex" ? "ex" : selStatus.value;
        save(`Unione ${unionShort(f)}: ${fullName(p)} e ${fullName(other || {})}`);
        renderRelations(p); render();
      };
      selType.addEventListener("change", applyUnion);
      selStatus.addEventListener("change", applyUnion);
      meta.appendChild(selType); meta.appendChild(selStatus);
      row.appendChild(meta);

      if (marr) { const info = document.createElement("div"); info.className = "rel-marriage"; info.textContent = marr; row.appendChild(info); }
      const editBox = document.createElement("div"); editBox.className = "rel-marriage-edit"; editBox.hidden = true;
      editBox.innerHTML = `
        <input type="text" class="mDate" placeholder="Data del ${escapeHtml(unionDateLabel(f))} (es. 12 GIU 1980)" value="${escapeHtml(f.marriageDate || "")}" />
        <input type="text" class="mPlace" placeholder="Luogo" value="${escapeHtml(f.marriagePlace || "")}" />
        <button class="btn btn-sm mSave" type="button">Salva</button>
      `;
      row.appendChild(editBox);
      marrBtn.addEventListener("click", () => { editBox.hidden = !editBox.hidden; });
      editBox.querySelector(".mSave").addEventListener("click", () => {
        if (!ensureCanEdit()) return;
        f.marriageDate = editBox.querySelector(".mDate").value.trim();
        f.marriagePlace = editBox.querySelector(".mPlace").value.trim();
        save(`Aggiornata data/luogo (${unionDateLabel(f)}): ${fullName(p)} e ${fullName(other || {})}`);
        renderRelations(p); render();
      });
      list.appendChild(row);
    };
    const cf = familyAsChild(p.id);
    if (cf) {
      if (cf.husb) addRow(fullName(findPerson(cf.husb) || {}), "padre", cf.husb, () => removeChildFromFamily(cf.id, p.id));
      if (cf.wife) addRow(fullName(findPerson(cf.wife) || {}), "madre", cf.wife, () => removeChildFromFamily(cf.id, p.id));
    }
    for (const f of familiesAsSpouse(p.id)) {
      const sp = partnerOf(f.id, p.id);
      if (sp) addSpouseRow(f, sp);
      for (const c of f.children) addRow(fullName(findPerson(c) || {}), "figlio/a", c, () => removeChildFromFamily(f.id, c));
    }
  }

  function saveCurrent(silent) {
    const p = findPerson(editingId); if (!p) return;
    if (!ensureCanEdit()) return;
    const oldPhoto = p.photo || "";
    p.first = $("#fFirst").value.trim(); p.last = $("#fLast").value.trim();
    p.sex = $("#fSex").value;
    p.birth = $("#fBirth").value.trim(); p.birthPlace = $("#fBirthPlace").value.trim();
    p.death = $("#fDeath").value.trim(); p.deathPlace = $("#fDeathPlace").value.trim();
    p.deceased = !!(p.death || p.deathPlace);
    p.notes = $("#fNotes").value; p.photo = tempPhoto || "";
    p.sourceType = $("#fSourceType").value || "ignota"; p.sourceUrl = $("#fSourceUrl").value.trim();
    save(`Modificata la scheda di ${fullName(p)}`); render();
    // La vecchia foto (se sostituita o rimossa) va cancellata da Storage SOLO ora che il
    // salvataggio è stato avviato: se ci pensassimo al clic su "Rimuovi", chiudendo
    // l'editor senza salvare perderemmo comunque il file mentre la scheda punta ancora ad esso.
    if (oldPhoto && oldPhoto !== p.photo) deletePhotoBestEffort(oldPhoto);
    if (!silent) closeEditor();
  }

  // ============================================================ OPERAZIONI RELAZIONALI
  function createPerson(opts) {
    const p = Object.assign({ id: newId("I"), first: "Nuova", last: "Persona", sex: "U", birth: "", birthPlace: "", death: "", deathPlace: "", deceased: false, notes: "", photo: "", sourceType: "ignota", sourceUrl: "" }, opts || {});
    if (!opts || !opts.id) p.id = newId("I");
    state.persons.push(p); return p;
  }

  // ============================================================ FONTE E AFFIDABILITÀ
  // Etichette e colori dei tipi di fonte (usati da badge e lista "da verificare").
  const SOURCE_META = {
    ignota: { label: "Fonte ignota", cls: "ignota" },
    atto: { label: "Atto originale", cls: "atto" },
    racconto: { label: "Racconto familiare", cls: "racconto" },
    albero: { label: "Da verificare", cls: "albero" },
  };
  function sourceMeta(t) { return SOURCE_META[t] || SOURCE_META.ignota; }

  // Garantisce che ogni persona abbia i campi fonte (retro-compatibile con i backup
  // vecchi: chi non li ha diventa "ignota"). Non altera i valori già presenti.
  function ensurePersonSources() {
    for (const p of state.persons) {
      if (!p.sourceType) p.sourceType = "ignota";
      if (typeof p.sourceUrl !== "string") p.sourceUrl = "";
    }
  }

  // Aggiorna il badge colorato in base al valore del selettore fonte.
  function updateSourceBadge() {
    const sel = document.getElementById("fSourceType");
    const badge = document.getElementById("fSourceBadge");
    if (!sel || !badge) return;
    const meta = sourceMeta(sel.value);
    badge.textContent = meta.label;
    badge.className = "source-badge " + meta.cls;
  }

  // Elenco delle persone con fonte da verificare (albero altrui oppure ignota).
  function openToVerify() {
    const items = state.persons.filter((p) => {
      const t = p.sourceType || "ignota";
      return t === "albero" || t === "ignota";
    });
    const rows = items.map((p) => {
      const meta = sourceMeta(p.sourceType || "ignota");
      const extra = [meta.label, formatDates(p)].filter(Boolean).join(" · ");
      return miniPersonHtml(p, extra);
    }).join("");
    const html = `<p class="focus-none">${items.length} persone con fonte da verificare (albero altrui o ignota). Clicca una riga per aprire la scheda; poi usa la matita per aggiornare la fonte.</p>` + (rows || `<p class="focus-none">Nessuna persona da verificare 🎉</p>`);
    const body = openModal("Dati da verificare", html);
    body.querySelectorAll(".mini-person").forEach((row) => row.addEventListener("click", () => { closeModal(); openDetail(row.dataset.id); }));
  }

  // ============================================================ CONTROLLI DI COERENZA
  // Calcola un elenco di potenziali problemi nei dati. Solo informativo: non blocca mai
  // il salvataggio.
  function computeChecks() {
    const out = [];
    const add = (cat, text, ids) => out.push({ cat, text, ids: (ids || []).filter(Boolean) });
    const thisYear = new Date().getFullYear();
    for (const p of state.persons) {
      const by = yearOf(p.birth), dy = yearOf(p.death);
      if (!p.death && !p.deceased && by != null && thisYear - by > 105) {
        add("Età", `Nato/a nel ${by} senza data di morte: avrebbe ${thisYear - by} anni (trattato/a come deceduto/a con data ignota).`, [p.id]);
      }
      if (by != null && dy != null && dy < by) {
        add("Date", `Morte (${dy}) prima della nascita (${by}).`, [p.id]);
      }
      const miss = [];
      if (!String(p.first || "").trim()) miss.push("nome");
      if (!String(p.last || "").trim()) miss.push("cognome");
      if (miss.length) add("Nomi", `Manca ${miss.join(" e ")}.`, [p.id]);
    }
    for (const f of state.families) {
      const parents = [f.husb, f.wife].map(findPerson).filter(Boolean);
      for (const cid of f.children) {
        const c = findPerson(cid); if (!c) continue;
        const cy = yearOf(c.birth); if (cy == null) continue;
        for (const par of parents) {
          const py = yearOf(par.birth); if (py == null) continue;
          if (py > cy) add("Genitori", `Genitore nato/a (${py}) dopo il figlio/a (${cy}).`, [par.id, c.id]);
          else {
            const at = cy - py;
            if (at < 14) add("Genitori", `Genitore aveva ${at} anni alla nascita del figlio/a.`, [par.id, c.id]);
            else if (at > 80) add("Genitori", `Genitore aveva ${at} anni alla nascita del figlio/a.`, [par.id, c.id]);
          }
        }
      }
      // Solo le unioni di tipo matrimonio (fidanzamenti/convivenze non seguono le
      // regole del matrimonio e genererebbero falsi allarmi).
      if (f.husb && f.wife && f.marriageDate && unionType(f) !== "fidanzamento" && unionType(f) !== "convivenza") {
        const my = yearOf(f.marriageDate);
        if (my != null) {
          for (const sid of [f.husb, f.wife]) {
            const s = findPerson(sid); if (!s) continue;
            const by = yearOf(s.birth);
            if (by != null && my - by < 14) add("Matrimoni", `Matrimonio nel ${my} quando uno sposo aveva ${my - by} anni.`, [f.husb, f.wife]);
            const dy = yearOf(s.death);
            if (dy != null && my > dy) add("Matrimoni", `Matrimonio nel ${my} dopo la morte di uno sposo (${dy}).`, [f.husb, f.wife]);
          }
        }
      }
    }
    return out;
  }

  function openChecks() {
    const items = computeChecks();
    const counts = {};
    for (const it of items) counts[it.cat] = (counts[it.cat] || 0) + 1;
    const catNames = ["Date", "Età", "Genitori", "Matrimoni", "Nomi"];
    let html = `<p class="focus-none">${items.length} segnalazioni (solo informative: non bloccano il salvataggio). Clicca un nome per aprire la scheda.</p>`;
    if (!items.length) html += `<p class="focus-none">Nessun problema rilevato 🎉</p>`;
    for (const cat of catNames) {
      const rows = items.filter((it) => it.cat === cat);
      if (!rows.length) continue;
      html += `<div class="focus-sect"><h4>${cat} (${counts[cat]})</h4>` +
        rows.map((it) => `<div class="check-row"><div class="check-text">${escapeHtml(it.text)}</div><div class="check-people">${
          it.ids.map((id) => { const pp = findPerson(id); return pp ? `<button class="btn btn-sm" data-id="${id}">${escapeHtml(fullName(pp))}</button>` : ""; }).join("")
        }</div></div>`).join("") + `</div>`;
    }
    // Conteggio coppie senza data di matrimonio (solo informativo, senza link).
    let noMarriage = 0;
    for (const f of state.families) if (f.husb && f.wife && unionType(f) === "matrimonio" && !String(f.marriageDate || "").trim()) noMarriage++;
    const nUnions = state.families.filter((f) => f.husb || f.wife).length;
    const nMulti = state.persons.filter((p) => familiesAsSpouse(p.id).length > 1).length;
    html += `<div class="focus-sect"><h4>Altro</h4><div class="check-row"><div class="check-text">Coppie senza data di matrimonio: ${noMarriage}.</div><div class="check-people"></div></div>` +
      `<div class="check-row"><div class="check-text">Unioni registrate: ${nUnions} · persone con più di un'unione: ${nMulti}.</div><div class="check-people"></div></div></div>`;
    const body = openModal("Controlli di coerenza", html);
    body.querySelectorAll(".check-people button").forEach((btn) => btn.addEventListener("click", () => { closeModal(); openDetail(btn.dataset.id); }));
  }

  // ============================================================ CALCOLATORE DI PARENTELA
  // Distanze di tutti gli antenati di una persona (BFS verso l'alto, percorsi più brevi).
  function ancestorMap(id) {
    const g = buildGraph();
    const res = {}; const seen = new Set([id]);
    const q = [{ id, dist: 0, path: [id] }];
    while (q.length) {
      const cur = q.shift();
      for (const par of (g.parent[cur.id] || [])) {
        if (seen.has(par)) continue;
        seen.add(par);
        const path = cur.path.concat(par);
        res[par] = { dist: cur.dist + 1, path };
        q.push({ id: par, dist: cur.dist + 1, path });
      }
    }
    return res;
  }
  function gLabel(sex, m, f, n) { return sex === "F" ? f : sex === "M" ? m : n; }
  function ancestorTerm(d, sex) {
    if (d === 1) return gLabel(sex, "padre", "madre", "genitore");
    if (d === 2) return gLabel(sex, "nonno", "nonna", "nonno/a");
    if (d === 3) return gLabel(sex, "bisnonno", "bisnonna", "bisnonno/a");
    if (d === 4) return gLabel(sex, "trisavolo", "trisavola", "trisavolo/a");
    return `antenato di ${d} generazioni`;
  }
  function uncleTerm(d, sex) {
    const base = gLabel(sex, "zio", "zia", "zio/zia");
    if (d === 2) return base;
    if (d === 3) return gLabel(sex, "prozio", "prozia", "prozio/a");
    return `${base} di ${d - 1}° grado`;
  }
  const ORDINALS = ["", "primo", "secondo", "terzo", "quarto", "quinto", "sesto", "settimo"];
  function cousinTerm(degree, removed) {
    const ord = degree < ORDINALS.length ? ORDINALS[degree] : `${degree}°`;
    let s = `cugini di ${ord} grado`;
    if (removed > 0) s += ` (${removed === 1 ? "una" : removed} generazion${removed === 1 ? "e" : "i"} di differenza)`;
    return s;
  }

  function computeKinship(aId, bId) {
    if (aId === bId) return { label: "È la stessa persona.", chain: null };
    const a = findPerson(aId), b = findPerson(bId);
    if (!a || !b) return { label: "Persona non trovata.", chain: null };
    const ancA = ancestorMap(aId), ancB = ancestorMap(bId);
    // A antenato di B / B antenato di A
    if (ancB[aId]) { const d = ancB[aId].dist; return { label: `${fullName(a)} è ${ancestorTerm(d, a.sex)} di ${fullName(b)}.`, chain: ancB[aId].path }; }
    if (ancA[bId]) { const d = ancA[bId].dist; return { label: `${fullName(b)} è ${ancestorTerm(d, b.sex)} di ${fullName(a)}.`, chain: ancA[bId].path }; }
    // Antenato comune più vicino (minimizza la distanza totale = percorso più breve)
    let best = null;
    for (const cid in ancA) if (ancB[cid]) {
      const da = ancA[cid].dist, db = ancB[cid].dist;
      const score = da + db;
      if (!best || score < best.score || (score === best.score && Math.abs(da - db) < Math.abs(best.da - best.db))) best = { cid, da, db, score };
    }
    if (!best) return affinity(aId, bId);
    const { da, db } = best;
    const pathA = ancA[best.cid].path, pathB = ancB[best.cid].path;
    const chain = pathA.concat(pathB.slice().reverse().slice(1)); // a -> comune -> b
    // Linea paterna/materna rispetto ad A (primo passo del percorso verso l'antenato comune)
    let side = "";
    if (pathA.length > 1) { const p1 = findPerson(pathA[1]); if (p1) side = p1.sex === "F" ? " (linea materna)" : p1.sex === "M" ? " (linea paterna)" : ""; }
    let label;
    if (da === 1 && db === 1) {
      const pa = new Set(buildGraph().parent[aId]); const pb = buildGraph().parent[bId];
      const same = pb.length > 0 && pb.every((p) => pa.has(p)) && pa.size === new Set(pb).size;
      label = same
        ? `${fullName(a)} e ${fullName(b)} sono fratelli/sorelle.`
        : `${fullName(a)} e ${fullName(b)} sono fratellastri/mezzi fratelli.`;
    } else if (da === 1 && db >= 2) {
      label = `${fullName(a)} è ${uncleTerm(db, a.sex)} di ${fullName(b)}${side}.`;
    } else if (db === 1 && da >= 2) {
      label = `${fullName(b)} è ${uncleTerm(da, b.sex)} di ${fullName(a)}.`;
    } else if (da >= 2 && db >= 2) {
      label = `${fullName(a)} e ${fullName(b)} sono ${cousinTerm(Math.min(da, db) - 1, Math.abs(da - db))}${side}.`;
    } else {
      label = `${fullName(a)} e ${fullName(b)} sono parenti (antenato comune: ${fullName(findPerson(best.cid) || {})}).`;
    }
    return { label, chain, commonId: best.cid };
  }

  // Parentela per solo matrimonio (affinità), casi comuni.
  function affinity(aId, bId) {
    const a = findPerson(aId), b = findPerson(bId);
    const g = buildGraph();
    if (familiesAsSpouse(aId).some((f) => partnerOf(f.id, aId) === bId)) return { label: `${fullName(a)} e ${fullName(b)} sono coniugi.`, chain: [aId, bId] };
    const bSpouses = familiesAsSpouse(bId).map((f) => partnerOf(f.id, bId)).filter(Boolean);
    for (const sp of bSpouses) if ((g.parent[sp] || []).includes(aId)) return { label: `${fullName(a)} è suocero/a di ${fullName(b)}.`, chain: [aId, sp, bId] };
    for (const c of (g.child[bId] || [])) if (familiesAsSpouse(c).some((f) => partnerOf(f.id, c) === aId)) return { label: `${fullName(a)} è genero/nuora di ${fullName(b)}.`, chain: [aId, c, bId] };
    for (const f of state.families) if (f.children.includes(bId)) {
      for (const sib of f.children) if (sib !== bId && familiesAsSpouse(sib).some((x) => partnerOf(x.id, sib) === aId)) return { label: `${fullName(a)} è cognato/a di ${fullName(b)}.`, chain: [aId, sib, bId] };
    }
    return { label: `Nessuna parentela trovata tra ${fullName(a)} e ${fullName(b)}.`, chain: null };
  }

  function showKinship(aId, bId) {
    const r = computeKinship(aId, bId);
    let html = `<p class="kin-result">${escapeHtml(r.label)}</p>`;
    if (r.chain && r.chain.length > 1) {
      html += `<div class="focus-sect"><h4>Catena di collegamento</h4><div class="kin-chain">${
        r.chain.map((id) => { const pp = findPerson(id); return pp ? `<button class="btn btn-sm" data-id="${id}">${escapeHtml(fullName(pp))}</button>` : ""; }).join("<span class=\"kin-arrow\">→</span>")
      }</div></div>`;
    }
    const body = openModal("Grado di parentela", html);
    body.querySelectorAll(".kin-chain button").forEach((btn) => btn.addEventListener("click", () => { closeModal(); openDetail(btn.dataset.id); }));
  }

  function openKinship() {
    openPersonPicker({ title: "Parentela: scegli la prima persona", onPick: (id1) => {
      openPersonPicker({ title: "Parentela: scegli la seconda persona", excludeIds: [id1], onPick: (id2) => showKinship(id1, id2) });
    } });
  }

  // ============================================================ LUOGHI E LINEA DEL TEMPO
  // Nascite e decessi per decennio (nessun servizio esterno, solo dati già presenti).
  function computeTimeline() {
    const births = {}, deaths = {};
    let minY = Infinity, maxY = -Infinity;
    for (const p of state.persons) {
      const by = yearOf(p.birth);
      if (by != null) { const dec = Math.floor(by / 10) * 10; births[dec] = (births[dec] || 0) + 1; minY = Math.min(minY, dec); maxY = Math.max(maxY, dec); }
      const dy = yearOf(p.death);
      if (dy != null) { const dec = Math.floor(dy / 10) * 10; deaths[dec] = (deaths[dec] || 0) + 1; minY = Math.min(minY, dec); maxY = Math.max(maxY, dec); }
    }
    if (!isFinite(minY)) return { decades: [], births, deaths };
    const decades = []; for (let d = minY; d <= maxY; d += 10) decades.push(d);
    return { decades, births, deaths };
  }
  function timelineSvg(tl) {
    const n = tl.decades.length;
    if (!n) return `<p class="focus-none">Nessuna data disponibile.</p>`;
    const W = 560, H = 180, padL = 30, padB = 24, padT = 10;
    const maxC = Math.max(1, ...tl.decades.map((d) => Math.max(tl.births[d] || 0, tl.deaths[d] || 0)));
    const bw = (W - padL - 10) / n, barW = Math.max(3, bw * 0.32), baseY = H - padB;
    let svg = `<svg viewBox="0 0 ${W} ${H}" width="100%" height="${H}" role="img" aria-label="Linea del tempo">`;
    svg += `<line x1="${padL}" y1="${baseY}" x2="${W - 10}" y2="${baseY}" stroke="#c7d0d8"/>`;
    tl.decades.forEach((d, i) => {
      const x = padL + i * bw, b = tl.births[d] || 0, dd = tl.deaths[d] || 0;
      const hB = (baseY - padT) * (b / maxC), hD = (baseY - padT) * (dd / maxC);
      svg += `<rect x="${x + 2}" y="${baseY - hB}" width="${barW}" height="${hB}" fill="#36a9d6"><title>${d}: ${b} nascite</title></rect>`;
      svg += `<rect x="${x + 3 + barW}" y="${baseY - hD}" width="${barW}" height="${hD}" fill="#9aa7b2"><title>${d}: ${dd} decessi</title></rect>`;
      if (n <= 12 || i % 2 === 0) svg += `<text x="${x + bw / 2}" y="${H - 6}" font-size="9" text-anchor="middle" fill="#8795a1">${d}</text>`;
    });
    svg += `</svg>`;
    return svg;
  }
  function computePlaces() {
    const b = {}, d = {};
    for (const p of state.persons) {
      const bp = (p.birthPlace || "").trim(); if (bp) b[bp] = (b[bp] || 0) + 1;
      const dp = (p.deathPlace || "").trim(); if (dp) d[dp] = (d[dp] || 0) + 1;
    }
    const top = (o) => Object.entries(o).sort((a, b2) => b2[1] - a[1]).slice(0, 20);
    return { births: top(b), deaths: top(d) };
  }
  // Geocodifica (Photon, basata su OpenStreetMap) con cache in localStorage.
  // Invia SOLO il nome del luogo, mai i nomi delle persone.
  const GEO_KEY = "albero-geo-v1";
  function loadGeoCache() { try { return JSON.parse(localStorage.getItem(GEO_KEY) || "{}"); } catch (_) { return {}; } }
  function saveGeoCache(c) { try { localStorage.setItem(GEO_KEY, JSON.stringify(c)); } catch (_) {} }
  function geocodePlace(name) {
    return new Promise((resolve) => {
      const cache = loadGeoCache();
      if (Object.prototype.hasOwnProperty.call(cache, name)) { resolve(cache[name]); return; }
      const url = "https://photon.komoot.io/api/?limit=1&lang=it&q=" + encodeURIComponent(name);
      fetch(url).then((r) => r.json()).then((j) => {
        let res = null;
        if (j && j.features && j.features.length) { const c = j.features[0].geometry.coordinates; res = { lat: c[1], lon: c[0] }; }
        cache[name] = res; saveGeoCache(cache); resolve(res);
      }).catch(() => resolve(null)); // fallimento di rete: non memorizzare, riprova dopo
    });
  }
  let geoMapInstance = null;
  function initGeoMap() {
    const el = document.getElementById("geoMap");
    if (!el) return;
    el.style.display = "block";
    if (!window.L) { el.innerHTML = `<p class="focus-none" style="padding:10px">Mappa non disponibile (libreria Leaflet non caricata). Controlla la connessione.</p>`; return; }
    const map = L.map(el, { scrollWheelZoom: false }).setView([42.5, 12.5], 5);
    geoMapInstance = map;
    L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", { maxZoom: 18, attribution: "© OpenStreetMap" }).addTo(map);
    setTimeout(() => map.invalidateSize(), 120);
    const births = {}, deaths = {};
    for (const p of state.persons) {
      const bp = (p.birthPlace || "").trim(); if (bp) births[bp] = (births[bp] || 0) + 1;
      const dp = (p.deathPlace || "").trim(); if (dp) deaths[dp] = (deaths[dp] || 0) + 1;
    }
    const places = [...new Set([...Object.keys(births), ...Object.keys(deaths)])].slice(0, 60);
    const bounds = [];
    let i = 0;
    const step = () => {
      if (i >= places.length) { if (bounds.length) map.fitBounds(bounds, { padding: [30, 30], maxZoom: 10 }); return; }
      const name = places[i++];
      geocodePlace(name).then((res) => {
        if (res && isFinite(res.lat) && isFinite(res.lon)) {
          const pos = [res.lat, res.lon]; bounds.push(pos);
          const b = births[name] || 0, d = deaths[name] || 0;
          const col = b ? "#36a9d6" : "#9aa7b2";
          L.circleMarker(pos, { radius: 4 + Math.min(8, Math.max(b, d)), color: col, fillColor: col, fillOpacity: 0.6, weight: 1 })
            .addTo(map).bindPopup(`${escapeHtml(name)}<br>Nascite: ${b} · Decessi: ${d}`);
        }
        setTimeout(step, 350);
      });
    };
    step();
  }

  function openPlacesTimeline() {
    geoMapInstance = null; // il contenitore viene ricreato ad ogni apertura
    const tl = computeTimeline(), pl = computePlaces();
    const list = (arr) => arr.length
      ? arr.map(([name, n]) => `<div class="stats-row"><span>${escapeHtml(name)}</span><b>${n}</b></div>`).join("")
      : `<p class="focus-none">Nessun luogo registrato.</p>`;
    const html = `<div class="focus-sect"><h4>Mappa (luoghi di nascita e morte)</h4>
        <button class="btn btn-sm" id="geoLoad">🌍 Mostra mappa</button>
        <p class="focus-none" style="margin-top:6px">La mappa si carica solo su richiesta; usa OpenStreetMap + geocodifica Photon (vengono inviati solo i nomi dei luoghi, mai i nomi delle persone). I luoghi non trovati vengono omessi.</p>
        <div id="geoMap" class="geo-map" style="display:none"></div>
      </div>
      <div class="focus-sect"><h4>Linea del tempo (nascite e decessi per decennio)</h4>
        <div class="tl-legend"><span class="tl-dot natal"></span> nascite <span class="tl-dot mort"></span> decessi</div>
        ${timelineSvg(tl)}</div>
      <div class="focus-sect"><h4>Luoghi di nascita (per frequenza)</h4>${list(pl.births)}</div>
      <div class="focus-sect"><h4>Luoghi di morte (per frequenza)</h4>${list(pl.deaths)}</div>`;
    const body = openModal("Mappa, luoghi e linea del tempo", html);
    const gb = body.querySelector("#geoLoad");
    if (gb) gb.addEventListener("click", () => { gb.disabled = true; gb.textContent = "Caricamento mappa…"; initGeoMap(); });
  }

  // Unione a cui aggiungere un figlio: se la persona ha PIÙ unioni si chiede quale
  // (i figli restano legati solo a quella coppia), altrimenti si usa l'unica esistente.
  function pickUnionForChild(parentId, onPick) {
    const unions = familiesAsSpouse(parentId);
    if (!unions.length) { onPick(null); return; }
    if (unions.length === 1) { onPick(unions[0].id); return; }
    openUnionChoice(parentId, onPick);
  }

  function addChildTo(parentId, famId) {
    if (!ensureCanEdit()) return;
    if (famId === undefined) { pickUnionForChild(parentId, (id) => addChildTo(parentId, id)); return; }
    const parentName = fullName(findPerson(parentId) || {});
    let fam = famId ? findFamily(famId) : null;
    if (!fam) {
      fam = newUnion();
      const parent = findPerson(parentId);
      if (parent && parent.sex === "F") fam.wife = parentId; else fam.husb = parentId;
    }
    const child = createPerson({ last: (findPerson(parentId) || {}).last || "" });
    const partner = findPerson(partnerOf(fam.id, parentId));
    fam.children.push(child.id);
    save(`Aggiunto/a figlio/a a ${parentName}${partner ? " e " + fullName(partner) : ""}`);
    render(); openEditor(child.id);
  }

  // Nuovo partner: crea SEMPRE una nuova unione (con tipo e stato scelti), così i
  // figli delle unioni esistenti restano dov'erano e con la coppia giusta.
  function addPartner(personId, type, status) {
    if (!ensureCanEdit()) return;
    const person = findPerson(personId); if (!person) return;
    const fam = newUnion(type, status);
    const partnerSex = person.sex === "F" ? "M" : person.sex === "M" ? "F" : "U";
    const firstNames = { matrimonio: "Coniuge", fidanzamento: "Partner", convivenza: "Partner", ex: "Ex" };
    const partner = createPerson({ first: firstNames[unionType(fam)] || "Partner", last: "", sex: partnerSex });
    if (person.sex === "F") { fam.wife = personId; fam.husb = partner.id; }
    else { fam.husb = personId; fam.wife = partner.id; }
    save(`Aggiunta unione (${unionShort(fam)}) a ${fullName(person)}`); render(); openEditor(partner.id);
  }

  function addParents(personId) {
    if (!ensureCanEdit()) return;
    let fam = familyAsChild(personId);
    if (!fam) { fam = { id: newId("F"), husb: null, wife: null, children: [personId] }; state.families.push(fam); }
    if (!fam.husb) { const f = createPerson({ first: "Padre", last: (findPerson(personId) || {}).last || "", sex: "M" }); fam.husb = f.id; }
    if (!fam.wife) { const m = createPerson({ first: "Madre", last: "", sex: "F" }); fam.wife = m.id; }
    save(`Aggiunti genitori a ${fullName(findPerson(personId) || {})}`); render();
  }

  function removeChildFromFamily(famId, childId) {
    if (!ensureCanEdit()) return;
    const f = findFamily(famId); if (!f) return;
    f.children = f.children.filter((c) => c !== childId); cleanupFamily(famId);
    save(`Scollegato/a ${fullName(findPerson(childId) || {})} dai genitori`); render();
  }

  function unlinkSpouse(famId, personId) {
    if (!ensureCanEdit()) return;
    const f = findFamily(famId); if (!f) return;
    if (f.husb === personId) f.husb = null; else if (f.wife === personId) f.wife = null;
    cleanupFamily(famId); save(`Scollegato coniuge di ${fullName(findPerson(personId) || {})}`); render();
  }

  function cleanupFamily(famId) {
    const f = findFamily(famId); if (!f) return;
    if (!f.husb && !f.wife && !f.children.length) state.families = state.families.filter((x) => x.id !== famId);
  }

  // ============================================================ COLLEGAMENTO PERSONE ESISTENTI
  // True se `ancestorId` è un antenato di `personId` (risalendo di genitore in genitore).
  // Serve per impedire i cicli (una persona antenata di sé stessa).
  function isAncestorOf(ancestorId, personId) {
    if (ancestorId === personId) return true;
    const g = buildGraph();
    const seen = new Set(); const st = [personId];
    while (st.length) {
      const x = st.pop();
      if (seen.has(x)) continue; seen.add(x);
      for (const p of (g.parent[x] || [])) { if (p === ancestorId) return true; st.push(p); }
    }
    return false;
  }

  // Assegna due coniugi agli slot husb/wife in base al sesso (fallback: riusa lo slot già occupato da 'a').
  function assignCouple(fam, a, b) {
    const man = [a, b].find((x) => x.sex === "M");
    const woman = [a, b].find((x) => x.sex === "F");
    if (man && woman) { fam.husb = man.id; fam.wife = woman.id; return; }
    if (fam.husb === a.id) fam.wife = b.id;
    else if (fam.wife === a.id) fam.husb = b.id;
    else if (a.sex === "F") { fam.wife = a.id; fam.husb = b.id; }
    else { fam.husb = a.id; fam.wife = b.id; }
  }

  // Inserisce `parent` come genitore in `fam`. Ritorna "ok" | "already" | "full".
  function setParentInFamily(fam, parent) {
    if (fam.husb === parent.id || fam.wife === parent.id) return "already";
    let slot = parent.sex === "F" ? "wife" : parent.sex === "M" ? "husb" : (!fam.husb ? "husb" : !fam.wife ? "wife" : null);
    if (slot && !fam[slot]) { fam[slot] = parent.id; return "ok"; }
    if (!fam.husb) { fam.husb = parent.id; return "ok"; }
    if (!fam.wife) { fam.wife = parent.id; return "ok"; }
    return "full";
  }

  function linkParent(childId, parentId) {
    if (!ensureCanEdit()) return;
    const child = findPerson(childId), parent = findPerson(parentId);
    if (!child || !parent) return;
    if (childId === parentId) { alert("Una persona non può essere genitore di sé stessa."); return; }
    if (isAncestorOf(childId, parentId)) { alert("Collegamento non valido: creerebbe un ciclo (una persona sarebbe antenata di sé stessa)."); return; }
    let fam = familyAsChild(childId);
    if (fam) {
      const r = setParentInFamily(fam, parent);
      if (r === "already") { showToast("Già collegato come genitore."); return; }
      if (r === "full") { alert("Questa persona ha già due genitori registrati. Scollega uno dei due prima di collegarne un altro."); return; }
    } else {
      fam = { id: newId("F"), husb: null, wife: null, children: [childId] };
      state.families.push(fam);
      setParentInFamily(fam, parent);
    }
    save(`Collegato ${fullName(parent)} come genitore di ${fullName(child)}`);
    render(); openEditor(childId);
  }

  function linkSpouse(personId, spouseId, type, status) {
    if (!ensureCanEdit()) return;
    const a = findPerson(personId), b = findPerson(spouseId);
    if (!a || !b) return;
    if (personId === spouseId) { alert("Una persona non può essere coniuge di sé stessa."); return; }
    if (familiesAsSpouse(personId).some((f) => partnerOf(f.id, personId) === spouseId)) { showToast("Già collegati da un'unione."); return; }
    // Se la persona ha un'unione senza l'altro partner, quella è la coppia dei suoi
    // figli e va completata; altrimenti si crea una NUOVA unione (i figli non si spostano).
    let fam = familiesAsSpouse(personId).find((f) => !partnerOf(f.id, personId));
    if (fam) { if (type) fam.type = type; if (status) fam.status = status; }
    else fam = newUnion(type, status);
    assignCouple(fam, a, b);
    save(`Collegato ${fullName(b)} a ${fullName(a)} (${unionShort(fam)})`);
    render(); openEditor(personId);
  }

  function linkChild(parentId, childId, famId) {
    if (!ensureCanEdit()) return;
    if (famId === undefined) { pickUnionForChild(parentId, (id) => linkChild(parentId, childId, id)); return; }
    const parent = findPerson(parentId), child = findPerson(childId);
    if (!parent || !child) return;
    if (parentId === childId) { alert("Una persona non può essere figlia di sé stessa."); return; }
    if (isAncestorOf(childId, parentId)) { alert("Collegamento non valido: creerebbe un ciclo."); return; }
    let fam = famId ? findFamily(famId) : null;
    const existing = familyAsChild(childId);
    if (existing && (!fam || existing.id !== fam.id)) { alert("Questa persona ha già dei genitori registrati. Scollegala prima dai suoi genitori attuali."); return; }
    if (!fam) { fam = newUnion(); if (parent.sex === "F") fam.wife = parentId; else fam.husb = parentId; }
    if (fam.children.includes(childId)) { showToast("Già collegato/a come figlio/a."); return; }
    fam.children.push(childId);
    const partner = findPerson(partnerOf(fam.id, parentId));
    save(`Collegato ${fullName(child)} come figlio/a di ${fullName(parent)}${partner ? " e " + fullName(partner) : ""}`);
    render(); openEditor(parentId);
  }

  // Selettore con ricerca per scegliere una persona esistente (mostra le date per distinguere gli omonimi).
  function openPersonPicker(opts) {
    const excluded = new Set(opts.excludeIds || []);
    const body = openModal(opts.title || "Scegli una persona", `
      <div class="search-wrap" style="width:100%">
        <input id="pickerSearch" type="search" placeholder="🔍 Cerca nome o cognome…" autocomplete="off" style="width:100%" />
      </div>
      <div id="pickerList" class="picker-list"></div>`);
    const input = body.querySelector("#pickerSearch");
    const list = body.querySelector("#pickerList");
    const renderList = () => {
      const words = norm(input.value).split(/\s+/).filter(Boolean);
      let items = state.persons.filter((p) => !excluded.has(p.id));
      if (words.length) items = items.filter((p) => { const hay = norm(fullName(p)); return words.every((w) => hay.includes(w)); });
      items = items.slice(0, 60);
      if (!items.length) { list.innerHTML = `<p class="focus-none">Nessuna persona trovata.</p>`; return; }
      list.innerHTML = items.map((p) => miniPersonHtml(p, formatDates(p))).join("");
      list.querySelectorAll(".mini-person").forEach((row) => row.addEventListener("click", () => { const id = row.dataset.id; closeModal(); opts.onPick(id); }));
    };
    input.addEventListener("input", renderList);
    renderList();
    setTimeout(() => input.focus(), 40);
  }

  // Elenco delle unioni per scegliere a quale aggiungere un figlio (i figli restano
  // legati solo alla coppia scelta). Include l'opzione "nuova unione senza partner".
  function openUnionChoice(personId, onPick) {
    const who = findPerson(personId) || {};
    const unions = familiesAsSpouse(personId);
    const rowBtn = (famId, title, sub, label) => `<button class="btn union-choice" data-fam="${famId || ""}">
        <span class="union-choice-main"><strong>${title}</strong> <span class="rel-kind">${label}</span></span>
        <span class="union-choice-sub">${sub}</span></button>`;
    const rows = unions.map((f) => {
      const sp = findPerson(partnerOf(f.id, personId));
      const kids = f.children.map(findPerson).filter(Boolean);
      const sub = kids.length ? `${kids.length} ${kids.length === 1 ? "figlio/a" : "figli"}: ${kids.slice(0, 4).map(fullName).join(", ")}${kids.length > 4 ? "…" : ""}` : "nessun figlio";
      return rowBtn(f.id, sp ? fullName(sp) : "Senza partner", sub, unionShort(f));
    }).join("");
    const body = openModal(`A quale unione? · ${fullName(who)}`, `
      <p class="focus-none">Scegli la coppia giusta: i figli vengono collegati solo a quella.</p>
      <div class="union-list">${rows}${rowBtn("", "Nuova unione senza partner", "utile per un figlio di cui si conosce un solo genitore", "")}</div>`);
    body.querySelectorAll(".union-choice").forEach((b) => b.addEventListener("click", () => {
      const id = b.dataset.fam || null;
      closeModal();
      onPick(id);
    }));
  }

  // Scelta "crea nuovo" / "collega esistente" per ogni punto di aggiunta parente.
  function openRelationChoice(kind, personId) {
    if (!ensureCanEdit()) return;
    const who = findPerson(personId); if (!who) return;
    const titles = { partner: "Aggiungi partner", child: "Aggiungi figlio/a", parents: "Aggiungi genitore" };
    const typeOptions = Object.keys(UNION_TYPES).map((k) => `<option value="${k}"${k === "matrimonio" ? " selected" : ""}>${UNION_TYPES[k]}</option>`).join("");
    const partnerFields = kind === "partner" ? `
      <div class="field-row union-fields">
        <label class="field"><span>Tipo di unione</span><select id="relType">${typeOptions}</select></label>
        <label class="field"><span>Stato</span><select id="relStatus">
          <option value="attuale" selected>Attuale</option>
          <option value="ex">Conclusa (ex)</option>
        </select></label>
      </div>
      <p class="focus-none">Il nuovo partner avrà una <strong>unione separata</strong>: i figli delle unioni esistenti restano dov'erano.</p>` : "";
    const body = openModal(`${titles[kind]} di ${fullName(who)}`, `
      ${partnerFields}
      <div class="choice-buttons">
        <button class="btn btn-primary" id="relNew">Crea nuova persona</button>
        <button class="btn" id="relLink">Collega persona esistente…</button>
      </div>`);
    const readKind = () => {
      const t = body.querySelector("#relType"), s = body.querySelector("#relStatus");
      const type = t ? t.value : "matrimonio";
      let status = s ? s.value : "attuale";
      if (type === "ex") status = "ex";
      return { type, status };
    };
    body.querySelector("#relNew").addEventListener("click", () => {
      const { type, status } = readKind();
      closeModal();
      if (kind === "partner") addPartner(personId, type, status);
      else if (kind === "child") addChildTo(personId);
      else { addParents(personId); openEditor(personId); }
    });
    body.querySelector("#relLink").addEventListener("click", () => {
      const { type, status } = readKind();
      closeModal();
      const pickTitle = kind === "partner" ? "Scegli il partner" : kind === "child" ? "Scegli il/la figlio/a" : "Scegli il genitore";
      openPersonPicker({ title: pickTitle, excludeIds: [personId], onPick: (id) => {
        if (kind === "partner") linkSpouse(personId, id, type, status);
        else if (kind === "child") linkChild(personId, id);
        else linkParent(personId, id);
      } });
    });
  }

  // ============================================================ UNISCI DOPPIONI
  // Unisce famiglie con la stessa coppia di coniugi (unendo i figli), per non duplicare.
  function dedupeFamilies() {
    const byKey = {}; const keep = [];
    for (const f of state.families) {
      if (f.husb && f.wife) {
        const key = f.husb + "|" + f.wife;
        if (byKey[key]) {
          const t = byKey[key];
          for (const c of f.children) if (!t.children.includes(c)) t.children.push(c);
          if (!t.marriageDate && f.marriageDate) t.marriageDate = f.marriageDate;
          if (!t.marriagePlace && f.marriagePlace) t.marriagePlace = f.marriagePlace;
          if (!t.type && f.type) t.type = f.type;
          if (!t.status && f.status) t.status = f.status;
          continue; // f assorbita nell'altra
        }
        byKey[key] = f;
      }
      keep.push(f);
    }
    state.families = keep;
  }

  // Fonde la scheda `dupId` dentro `keepId` applicando i valori scelti campo per campo.
  function mergePersons(keepId, dupId, chosen) {
    const keep = findPerson(keepId), dup = findPerson(dupId);
    if (!keep || !dup) return;
    const oldKeepPhoto = keep.photo || "", oldDupPhoto = dup.photo || "";
    const fields = ["first", "last", "sex", "birth", "birthPlace", "death", "deathPlace", "notes", "sourceType", "sourceUrl", "photo"];
    for (const f of fields) {
      const src = chosen[f] === "B" ? dup : keep;
      keep[f] = src[f];
    }
    keep.deceased = !!(keep.death || keep.deathPlace);
    // Trasferisce i collegamenti da dup a keep, evitando auto-matrimoni e figli duplicati.
    for (const fam of state.families) {
      const husbWasDup = fam.husb === dupId, wifeWasDup = fam.wife === dupId;
      if (husbWasDup && fam.wife === keepId) fam.husb = null;        // erano coniugi tra loro
      else if (wifeWasDup && fam.husb === keepId) fam.wife = null;
      else { if (husbWasDup) fam.husb = keepId; if (wifeWasDup) fam.wife = keepId; }
      if (fam.children.includes(dupId)) {
        const out = [];
        for (const c of fam.children) { const cc = c === dupId ? keepId : c; if (!out.includes(cc)) out.push(cc); }
        fam.children = out;
      }
    }
    state.persons = state.persons.filter((p) => p.id !== dupId);
    dedupeFamilies();
    state.families = state.families.filter((f) => f.husb || f.wife || f.children.length);
    if (viewState.focusId === dupId) viewState.focusId = keepId;
    if (detailId === dupId) { detailId = keepId; }
    save(`Unite le schede: ${fullName(dup)} → ${fullName(keep)}`);
    render();
    // Foto non più referenziate: rimuovi da Storage (best effort, non blocca).
    const finalPhoto = keep.photo || "";
    if (oldKeepPhoto && oldKeepPhoto !== finalPhoto) deletePhotoBestEffort(oldKeepPhoto);
    if (oldDupPhoto && oldDupPhoto !== finalPhoto) deletePhotoBestEffort(oldDupPhoto);
  }

  // Confronto campo per campo tra due schede, con scelta del valore da tenere.
  function openMerge(aId, bId) {
    if (!ensureCanEdit()) return;
    if (aId === bId) { alert("Scegli due schede diverse."); return; }
    const a = findPerson(aId), b = findPerson(bId);
    if (!a || !b) return;
    const fields = [
      ["first", "Nome"], ["last", "Cognome"], ["sex", "Sesso"],
      ["birth", "Data nascita"], ["birthPlace", "Luogo nascita"],
      ["death", "Data morte"], ["deathPlace", "Luogo morte"],
      ["notes", "Note"], ["sourceType", "Fonte"], ["sourceUrl", "Link fonte"], ["photo", "Foto"],
    ];
    const showVal = (p, f) => {
      if (f === "sex") return p.sex === "F" ? "Femmina" : p.sex === "M" ? "Maschio" : "Non spec.";
      if (f === "sourceType") return sourceMeta(p.sourceType || "ignota").label;
      if (f === "photo") return p.photo ? "sì" : "no";
      if (f === "notes") return (p.notes || "").slice(0, 80);
      return p[f] || "";
    };
    const def = (f) => (a[f] ? "A" : (b[f] ? "B" : "A"));
    const rows = fields.map(([f, label]) => {
      const d = def(f);
      const va = escapeHtml(showVal(a, f)) || "<i>—</i>";
      const vb = escapeHtml(showVal(b, f)) || "<i>—</i>";
      return `<div class="merge-field">
        <div class="merge-label">${label}</div>
        <label class="merge-opt"><input type="radio" name="mf_${f}" value="A" ${d === "A" ? "checked" : ""}> <span><b>A</b> ${va}</span></label>
        <label class="merge-opt"><input type="radio" name="mf_${f}" value="B" ${d === "B" ? "checked" : ""}> <span><b>B</b> ${vb}</span></label>
      </div>`;
    }).join("");
    const fam = (p) => {
      const cf = familyAsChild(p.id);
      const parents = cf ? [findPerson(cf.husb), findPerson(cf.wife)].filter(Boolean).map(fullName).join(", ") : "";
      const sp = familiesAsSpouse(p.id).map((f) => { const s = findPerson(partnerOf(f.id, p.id)); return s ? fullName(s) : null; }).filter(Boolean).join(", ");
      const ch = [...new Set(familiesAsSpouse(p.id).flatMap((f) => f.children.map(findPerson).filter(Boolean)).map(fullName))].join(", ");
      return { parents, sp, ch };
    };
    const fa = fam(a), fb = fam(b);
    const famRow = (label, va, vb) => `<div class="merge-fam-row"><span class="merge-label">${label}</span><span><b>A</b> ${escapeHtml(va) || "—"}</span><span><b>B</b> ${escapeHtml(vb) || "—"}</span></div>`;
    const body = openModal("Unisci due schede", `
      <p class="focus-none">Scegli campo per campo quale valore tenere. I collegamenti familiari verranno uniti; la scheda duplicata sarà eliminata.</p>
      <div class="merge-cols"><div><b>A</b> ${escapeHtml(fullName(a))}</div><div><b>B</b> ${escapeHtml(fullName(b))}</div></div>
      <div id="mergeFields">${rows}</div>
      <div class="focus-sect"><h4>Collegamenti (verranno uniti)</h4>
        ${famRow("Genitori", fa.parents, fb.parents)}
        ${famRow("Coniugi", fa.sp, fb.sp)}
        ${famRow("Figli", fa.ch, fb.ch)}
      </div>
      <div class="focus-actions">
        <button class="btn" id="mergeCancel">Annulla</button>
        <button class="btn btn-primary" id="mergeGo">Unisci</button>
      </div>`);
    body.querySelector("#mergeCancel").addEventListener("click", closeModal);
    body.querySelector("#mergeGo").addEventListener("click", () => {
      const chosen = {};
      for (const [f] of fields) { const r = body.querySelector(`input[name="mf_${f}"]:checked`); chosen[f] = r ? r.value : "A"; }
      const relB = familiesAsSpouse(bId).length + (familyAsChild(bId) ? 1 : 0);
      const msg = `Unire le due schede?\n\nMANTENGO: ${fullName(a)} (${aId})\nELIMINO: ${fullName(b)} (${bId})\n\nI collegamenti della scheda eliminata (${relB} famiglie collegate) passeranno a quella mantenuta.\n\nContinuare?`;
      if (!confirm(msg)) return;
      closeModal();
      mergePersons(aId, bId, chosen);
    });
  }

  // Coppie candidate al confronto: stesso nome/cognome e anni di nascita uguali o simili (±1).
  function duplicateKey(p) {
    if (!String(p.first || "").trim() && !String(p.last || "").trim()) return "";
    return norm(fullName(p))
      .replace(/["'«»“”]/g, " ")
      .replace(/[^a-z0-9]+/g, " ")
      .split(/\s+/).filter(Boolean).sort().join(" ");
  }

  function computeDuplicatePairs() {
    const byName = {};
    for (const p of state.persons) {
      const key = duplicateKey(p);
      if (!key) continue;
      (byName[key] = byName[key] || []).push(p);
    }
    const pairs = [];
    for (const key in byName) {
      const arr = byName[key];
      for (let i = 0; i < arr.length; i++) for (let j = i + 1; j < arr.length; j++) {
        const A = arr[i], B = arr[j];
        const ya = yearOf(A.birth), yb = yearOf(B.birth);
        const dateSim = (ya == null || yb == null) ? true : Math.abs(ya - yb) <= 1;
        if (dateSim) pairs.push({ a: A, b: B });
      }
    }
    return pairs;
  }

  function openDuplicatesPanel() {
    const pairs = computeDuplicatePairs();
    const rows = pairs.map(({ a, b }) => `
      <div class="dupe-row">
        <div><b>${escapeHtml(fullName(a))}</b><br><span class="mini-extra">${escapeHtml(formatDates(a) || "—")}</span></div>
        <div><b>${escapeHtml(fullName(b))}</b><br><span class="mini-extra">${escapeHtml(formatDates(b) || "—")}</span></div>
        ${canEdit() ? `<button class="btn btn-sm" data-a="${a.id}" data-b="${b.id}">Confronta</button>` : ""}
      </div>`).join("");
    const html = pairs.length
      ? `<p class="focus-none">${pairs.length} coppie con stesso nome (anche con nomi tra virgolette) e date uguali/simili.${canEdit() ? " Controlla e unisci quelle giuste." : " Elenco in sola lettura."}</p>${rows}`
      : `<p class="focus-none">Nessun possibile doppione trovato 🎉</p>`;
    const body = openModal("Possibili doppioni", html);
    body.querySelectorAll(".dupe-row button").forEach((btn) => btn.addEventListener("click", () => { closeModal(); openMerge(btn.dataset.a, btn.dataset.b); }));
  }

  // Seleziona due schede e apre il confronto.
  function startMergeFlow() {
    openPersonPicker({ title: "Unisci: scegli la prima scheda", onPick: (id1) => {
      openPersonPicker({ title: "Unisci: scegli la seconda scheda", excludeIds: [id1], onPick: (id2) => openMerge(id1, id2) });
    } });
  }

  function deletePerson(id) {
    if (!ensureCanEdit()) return;
    const removed = findPerson(id) || {};
    const name = fullName(removed);
    if (removed.photo) deletePhotoBestEffort(removed.photo);
    state.persons = state.persons.filter((p) => p.id !== id);
    for (const f of state.families) {
      if (f.husb === id) f.husb = null; if (f.wife === id) f.wife = null;
      f.children = f.children.filter((c) => c !== id);
    }
    state.families = state.families.filter((f) => f.husb || f.wife || f.children.length);
    save(`Eliminata la persona: ${name}`); render();
  }

  // ============================================================ IMPORT / EXPORT
  function importGedcomText(text) {
    if (!ensureCanEdit()) return;
    const data = window.GEDCOM.parse(text);
    if (!data.persons.length) { alert("Nessuna persona trovata nel file GEDCOM."); return; }
    state = data; seq = 1;
    state.persons.forEach((p) => bumpSeq(p.id)); state.families.forEach((f) => bumpSeq(f.id));
    ensurePersonSources();
    save("Importato albero da file GEDCOM"); render(); fitToScreen();
  }
  function bumpSeq(id) { const m = String(id).match(/(\d+)/); if (m) seq = Math.max(seq, parseInt(m[1], 10) + 1); }

  function downloadFile(name, content, mime) {
    const url = URL.createObjectURL(new Blob([content], { type: mime }));
    const a = document.createElement("a"); a.href = url; a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  // ============================================================ DATI INIZIALI
  function seedData() {
    const P = [];
    const mk = (id, first, last, sex, opts) =>
      P.push(Object.assign({ id, first, last, sex, birth: "", birthPlace: "", death: "", deathPlace: "", deceased: false, notes: "", photo: "" }, opts || {}));

    mk("I1", "Carlo", "Caroti Ghelli", "M", { deceased: true });
    mk("I2", "Emma", "Baldacci", "F", { deceased: true });
    mk("I3", "Sconosciuto", "Capobianchi", "M", { deceased: true });
    mk("I4", "Sconosciuto", "", "F", { deceased: true });
    mk("I5", "Franco", "Caroti Ghelli", "M");
    mk("I6", "Rosaria", "", "F");
    mk("I7", "Piero", "Caroti Ghelli", "M");
    mk("I8", "Miranda", "Capobianchi", "F");
    mk("I9", "Claudio", "Capobianchi", "M");
    mk("I10", "Francesca", "Caroti Ghelli", "F");
    mk("I11", "Cristina", "Caroti Ghelli", "F");
    mk("I12", "Enrico", "Caroti Ghelli", "M");
    mk("I13", "Michela", "La Marca", "F");
    mk("I14", "Alessandro", "De Notariis", "M");
    mk("I15", "Claudia", "Caroti Ghelli", "F");
    mk("I16", "Rocco", "Caroti Ghelli", "M");
    mk("I17", "Pietro", "Caroti Ghelli", "M");
    mk("I18", "Matilde", "De Notariis", "F");
    mk("I19", "Matteo", "De Notariis", "M");

    const F = [];
    const fam = (id, husb, wife, children) => F.push({ id, husb, wife, children });
    fam("F1", "I1", "I2", ["I5", "I7"]);
    fam("F2", "I3", "I4", ["I8", "I9"]);
    fam("F3", "I5", "I6", ["I10", "I11"]);
    fam("F4", "I7", "I8", ["I12", "I15"]);
    fam("F5", "I12", "I13", ["I16", "I17"]);
    fam("F6", "I14", "I15", ["I18", "I19"]);
    state = { persons: P, families: F }; seq = 20; ensurePersonSources();
  }

  // ============================================================ MODALE GENERICA
  function openModal(title, bodyHtml) {
    $("#modalTitle").textContent = title;
    $("#modalBody").innerHTML = bodyHtml;
    $("#modal").hidden = false;
    return $("#modalBody");
  }
  function closeModal() { $("#modal").hidden = true; }

  // Riga-persona cliccabile riutilizzata da ricerca / famiglia stretta / statistiche
  function miniPersonHtml(p, extra) {
    const dotCls = p.sex === "M" ? "male" : p.sex === "F" ? "female" : "unknown";
    return `<div class="mini-person" data-id="${p.id}">
      <span class="mini-dot ${dotCls}"></span>
      <span class="mini-name">${escapeHtml(fullName(p))}</span>
      <span class="mini-extra">${escapeHtml(extra != null ? extra : (formatDates(p) || ""))}</span>
    </div>`;
  }

  // ============================================================ RICERCA
  function escapeRegExp(s) { return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"); }
  function highlightText(text, words) {
    let h = escapeHtml(String(text || ""));
    for (const w of words) {
      if (!w || w.length < 2) continue;
      try { h = h.replace(new RegExp("(" + escapeRegExp(w) + ")", "gi"), "<mark>$1</mark>"); } catch (_) {}
    }
    return h;
  }
  // Per le schede senza nome: un elemento distintivo (parenti, anni, luogo) al posto
  // di 13 righe identiche "(senza nome)".
  function unnamedDescriptor(p, depth) {
    depth = depth || 0;
    const named = (x) => !!(x && (String(x.first || "").trim() || String(x.last || "").trim()));
    const cf = familyAsChild(p.id);
    if (cf) {
      const pars = [cf.husb, cf.wife].map(findPerson).filter(Boolean).filter(named);
      if (pars.length) {
        const word = p.sex === "F" ? "figlia di" : p.sex === "M" ? "figlio di" : "figlio/a di";
        return word + " " + pars.map(fullName).join(" e ");
      }
    }
    const spouses = familiesAsSpouse(p.id).map((f) => findPerson(partnerOf(f.id, p.id))).filter(Boolean);
    const spNamed = spouses.find(named);
    if (spNamed) return "coniuge di " + fullName(spNamed);
    // Figli con nome: distinguono padre/madre anche quando entrambi i coniugi sono senza nome.
    const kids = familiesAsSpouse(p.id).flatMap((f) => f.children.map(findPerson).filter(Boolean)).filter(named);
    if (kids.length) {
      const word = p.sex === "F" ? "madre di" : p.sex === "M" ? "padre di" : "genitore di";
      return word + " " + fullName(kids[0]);
    }
    // Coniuge senza nome: usa i suoi genitori/figli per distinguere la riga.
    if (spouses.length && depth < 2) {
      const sp = spouses[0];
      const spCf = familyAsChild(sp.id);
      const spPars = spCf ? [spCf.husb, spCf.wife].map(findPerson).filter(Boolean).filter(named) : [];
      if (spPars.length) return `coniuge di persona senza nome (figlio/a di ${spPars.map(fullName).join(" e ")})`;
      const spKids = familiesAsSpouse(sp.id).flatMap((f) => f.children.map(findPerson).filter(Boolean)).filter(named);
      if (spKids.length) return `coniuge di persona senza nome (genitore di ${fullName(spKids[0])})`;
      const spMeta = [yearOf(sp.birth) ? "n. " + yearOf(sp.birth) : "", shortPlace(sp.birthPlace || sp.deathPlace || "")].filter(Boolean).join(" · ");
      if (spMeta) return `coniuge di persona senza nome (${spMeta})`;
    }
    const yr = yearOf(p.birth);
    const pl = shortPlace(p.birthPlace || p.deathPlace || "");
    if (yr || pl) return [yr ? "n. " + yr : "", pl].filter(Boolean).join(" · ");
    return "dati non disponibili";
  }
  function searchRowHtml(p, words) {
    const named = !!(String(p.first || "").trim() || String(p.last || "").trim());
    const nm = named ? fullName(p) : "Senza nome";
    // Partner (unioni) anche nella ricerca: così si vede subito con chi è sposato/a o
    // fidanzato/a, e con che stato.
    const partners = familiesAsSpouse(p.id).map((f) => {
      const sp = findPerson(partnerOf(f.id, p.id));
      return sp ? `${fullName(sp)}${unionStatus(f) === "ex" ? " (ex)" : ""}` : null;
    }).filter(Boolean);
    const meta = [
      named ? "" : unnamedDescriptor(p),
      formatDates(p),
      [p.birthPlace, p.deathPlace].filter(Boolean).map(shortPlace).join(" → "),
      partners.length ? "con " + partners.slice(0, 2).join(", ") + (partners.length > 2 ? "…" : "") : "",
    ].filter(Boolean).join(" · ");
    const vis = lastLayout && lastLayout.pos[p.id];
    const dot = p.sex === "M" ? "male" : p.sex === "F" ? "female" : "unknown";
    return `<div class="mini-person search-person" data-id="${p.id}" title="${escapeHtml(nm + (meta ? " · " + meta : ""))}">
      <span class="mini-dot ${dot}"></span>
      <div class="sp-main">
        <div class="sp-name">${highlightText(nm, words)}</div>
        ${meta ? `<div class="sp-meta">${highlightText(meta, words)}</div>` : ""}
      </div>
      ${vis ? "" : `<span class="sp-flag" title="La persona non è tra le carte attualmente disegnate">fuori dalla vista attuale</span>`}
    </div>`;
  }

  function bindSearch() {
    const box = $("#searchBox"), res = $("#searchResults");
    const hide = () => { res.hidden = true; };
    box.addEventListener("input", () => {
      const q = box.value.trim().toLowerCase();
      if (q.length < 2) { hide(); return; }
      // Cerca in nome, luoghi e date; ogni parola digitata deve comparire da qualche parte
      // (es. "rossi firenze 1950"), senza distinguere maiuscole e accenti.
      const words = norm(q).split(/\s+/).filter(Boolean);
      const matches = state.persons.filter((p) => {
        const hay = norm([fullName(p), p.birthPlace, p.deathPlace, p.birth, p.death].join(" "));
        return words.every((w) => hay.includes(w));
      });
      if (!matches.length) { res.innerHTML = `<div class="search-empty">Nessun risultato (0)</div>`; res.hidden = false; return; }
      const shown = matches.slice(0, 12);
      const countLabel = matches.length === 1 ? "1 risultato" : `${matches.length} risultati` + (matches.length > shown.length ? ` · primi ${shown.length}` : "");
      res.innerHTML = `<div class="search-count">${countLabel}</div>` + shown.map((p) => searchRowHtml(p, words)).join("");
      res.hidden = false;
    });
    res.addEventListener("mousedown", (e) => {
      const row = e.target.closest(".mini-person"); if (!row) return;
      e.preventDefault();
      const id = row.dataset.id;
      box.value = ""; hide(); box.blur();
      const swrap = document.querySelector(".search-wrap"); if (swrap) swrap.classList.remove("open");
      if (viewState.mode !== "all") { setFocus(id); return; } // in modalità focus, ri-centra su di lei
      if (lastLayout && lastLayout.pos[id]) centerOnPerson(id);
      else openFocus(id); // nascosta dalla linea genealogica: mostra la famiglia stretta
    });
    box.addEventListener("blur", () => setTimeout(hide, 200));
    box.addEventListener("keydown", (e) => { if (e.key === "Escape") { box.value = ""; hide(); box.blur(); } });
  }

  function animateWorld() {
    worldEl.classList.add("animating");
    clearTimeout(worldEl._at);
    worldEl._at = setTimeout(() => worldEl.classList.remove("animating"), 480);
  }

  function centerOnPerson(id, animate) {
    const pp = lastLayout && lastLayout.pos[id];
    if (!pp) { openFocus(id); return; }
    const vw = viewportEl.clientWidth, vh = viewportEl.clientHeight;
    if (view.scale < 0.7) view.scale = 0.9;
    view.x = vw / 2 - (pp.x + CARD_W / 2) * view.scale;
    view.y = vh / 2.6 - pp.y * view.scale;
    // Non lasciare carte sopra il bordo superiore (header/hint): sposta giù la vista
    // quanto basta, senza cambiare lo zoom scelto.
    if (lastLayout && lastLayout.pos) {
      let minY = Infinity;
      for (const id in lastLayout.pos) minY = Math.min(minY, lastLayout.pos[id].y);
      if (isFinite(minY)) {
        const top = view.y + minY * view.scale;
        if (top < 46) view.y += 46 - top;
      }
    }
    if (animate) animateWorld();
    applyTransform(); saveView();
    if (!animate) {
      const el = cardsEl.querySelector(`.card[data-id="${id}"]`);
      if (el) { el.classList.remove("flash"); void el.offsetWidth; el.classList.add("flash"); setTimeout(() => el.classList.remove("flash"), 2800); }
    }
  }

  // ============================================================ FAMIGLIA STRETTA
  function openFocus(id) {
    const p = findPerson(id); if (!p) return;
    const cf = familyAsChild(id);
    const parents = [], siblings = [];
    if (cf) {
      if (cf.husb && findPerson(cf.husb)) parents.push(findPerson(cf.husb));
      if (cf.wife && findPerson(cf.wife)) parents.push(findPerson(cf.wife));
      for (const c of cf.children) if (c !== id && findPerson(c)) siblings.push(findPerson(c));
    }
    const unions = familiesAsSpouse(id).map((f) => ({
      f,
      spouse: findPerson(partnerOf(f.id, id)),
      children: f.children.map(findPerson).filter(Boolean),
    }));
    const sect = (title, arr) => arr.length ? `<div class="focus-sect"><h4>${title}</h4>${arr.map((x) => miniPersonHtml(x)).join("")}</div>` : "";
    // Conteggi espliciti: la famiglia stretta (coppia + figli + coniugi dei figli) non è
    // il totale dei discendenti del ramo (che include nipoti e livelli successivi).
    const immediate = new Set([id]);
    for (const u of unions) { if (u.spouse) immediate.add(u.spouse.id); u.children.forEach((c) => immediate.add(c.id)); }
    let html = `<div class="focus-me">${miniPersonHtml(p)}</div>`;
    html += `<p class="focus-count">${immediate.size} persone nella famiglia stretta · ${countDescendants(id)} discendenti totali (inclusi nipoti)</p>`;
    html += sect("Genitori", parents);
    html += sect("Fratelli e sorelle", siblings);
    for (const u of unions) {
      const label = ` <span class="rel-kind">${escapeHtml(unionShort(u.f))}</span>`;
      if (u.spouse) html += sect("Coniuge" + label, [u.spouse]);
      html += sect("Figli" + label, u.children);
    }
    if (!parents.length && !siblings.length && !unions.length) html += `<p class="focus-none">Nessuna relazione registrata.</p>`;
    const visible = lastLayout && lastLayout.pos[id];
    html += `<div class="focus-actions">
      ${visible ? `<button class="btn" id="focusCenter">Mostra nell'albero</button>` : ""}
      <button class="btn" id="focusFamily">Esplora la sua famiglia</button>
    </div>`;
    const body = openModal("Famiglia di " + fullName(p), html);
    body.querySelectorAll(".mini-person").forEach((row) => {
      if (row.dataset.id !== id) row.addEventListener("click", () => openFocus(row.dataset.id));
    });
    const fc = body.querySelector("#focusCenter");
    if (fc) fc.addEventListener("click", () => { closeModal(); centerOnPerson(id); });
    body.querySelector("#focusFamily").addEventListener("click", () => { closeModal(); viewState.focusId = id; setViewMode("descendants"); });
  }

  // ============================================================ SCHEDA PERSONA (SOLA LETTURA)
  function applyDetailSelection() {
    cardsEl.querySelectorAll(".card").forEach((el) => el.classList.toggle("is-selected", el.dataset.id === detailId));
  }
  // Sposta zoom e minimappa a sinistra quando un pannello laterale è aperto, così
  // non finiscono sotto la scheda.
  function syncPanelOffset() {
    const ed = document.getElementById("editor"), de = document.getElementById("detail");
    const open = !!((ed && !ed.hidden) || (de && !de.hidden));
    document.body.classList.toggle("panel-open", open);
  }
  function closeDetail() {
    detailId = null;
    const ov = document.getElementById("detailOverlay"), d = document.getElementById("detail");
    if (ov) ov.hidden = true;
    if (d) d.hidden = true;
    applyDetailSelection();
    syncPanelOffset();
  }
  function openDetail(id) {
    const p = findPerson(id); if (!p) return;
    detailId = id;
    // "Aggiungi partner" solo per l'editor autorizzato (gli ospiti sono in sola lettura).
    const ap = document.getElementById("detailAddPartner");
    if (ap) ap.hidden = !canEdit();
    renderDetail(p);
    document.getElementById("detailOverlay").hidden = false;
    document.getElementById("detail").hidden = false;
    applyDetailSelection();
    syncPanelOffset();
  }
  function renderDetail(p) {
    document.getElementById("detailTitle").textContent = fullName(p);
    const cf = familyAsChild(p.id);
    const parents = [], siblings = [];
    if (cf) {
      if (cf.husb && findPerson(cf.husb)) parents.push(findPerson(cf.husb));
      if (cf.wife && findPerson(cf.wife)) parents.push(findPerson(cf.wife));
      for (const c of cf.children) if (c !== p.id && findPerson(c)) siblings.push(findPerson(c));
    }
    const unions = familiesAsSpouse(p.id).map((f) => ({ f, spouse: findPerson(partnerOf(f.id, p.id)), children: f.children.map(findPerson).filter(Boolean) }));
    const meta = sourceMeta(p.sourceType || "ignota");
    const ageTxt = ageText(p, true);
    const st = lifeStatus(p);
    const sexLabel = p.sex === "F" ? "Femmina" : p.sex === "M" ? "Maschio" : "Non specificato";
    const avatar = p.photo
      ? `<div class="detail-avatar" style="background-image:url('${p.photo}')"></div>`
      : `<div class="detail-avatar initials" style="color:${p.sex === "F" ? "#e98aa6" : p.sex === "M" ? "#36a9d6" : "#8795a1"}">${escapeHtml(personInitials(p))}</div>`;
    const birthVal = [(p.birth || "").trim(), (p.birthPlace || "").trim()].filter(Boolean).join(" · ") || "—";
    const deathVal = st.key === "deceased"
      ? ([(p.death || "").trim(), (p.deathPlace || "").trim()].filter(Boolean).join(" · ") || "Deceduto/a (data non nota)")
      : st.key === "assumedDead" ? "Data non nota (nato/a oltre 105 anni fa)"
      : st.key === "unknown" ? "Non nota" : "In vita";
    const fact = (label, val) => `<div class="detail-fact"><dt>${label}</dt><dd>${val}</dd></div>`;
    let html = `<div class="detail-hero">${avatar}
        <div class="detail-hero-info">
          <div class="detail-name">${escapeHtml(fullName(p))}</div>
          <div class="detail-sub">${escapeHtml(sexLabel)}${ageTxt ? " · " + escapeHtml(ageTxt) : ""}</div>
          <span class="source-badge ${meta.cls}">${escapeHtml(meta.label)}</span>
        </div></div>
      <dl class="detail-facts">
        ${fact("Nascita", escapeHtml(birthVal))}
        ${fact("Morte", escapeHtml(deathVal))}
        ${fact("Età", ageTxt ? escapeHtml(ageTxt) : "—")}
        ${fact("Sesso", escapeHtml(sexLabel))}
      </dl>`;
    if (p.sourceUrl) html += `<p class="detail-source">Fonte: <a href="${escapeHtml(p.sourceUrl)}" target="_blank" rel="noopener">${escapeHtml(p.sourceUrl)}</a></p>`;
    if (p.notes) html += `<div class="detail-notes"><h4>Note</h4><p>${escapeHtml(p.notes).replace(/\n/g, "<br>")}</p></div>`;
    const sect = (title, rows) => rows ? `<div class="focus-sect"><h4>${title}</h4>${rows}</div>` : "";
    html += sect("Genitori", parents.map((x) => miniPersonHtml(x)).join(""));
    html += sect("Fratelli e sorelle", siblings.map((x) => miniPersonHtml(x)).join(""));
    // Unioni: per ciascuna il partner, tipo e stato, e i figli di QUELLA unione.
    for (const u of unions) {
      const marr = formatMarriage(u.f);
      const head = `${u.spouse ? "Unione con " + escapeHtml(fullName(u.spouse)) : "Unione senza partner registrato"}` +
        ` <span class="rel-kind">${escapeHtml(unionShort(u.f))}</span>`;
      let block = `<div class="focus-sect union-sect"><h4>${head}</h4>`;
      if (marr) block += `<div class="rel-marriage">${escapeHtml(marr)}</div>`;
      if (u.spouse) block += miniPersonHtml(u.spouse);
      block += u.children.length
        ? `<div class="union-kids-title">Figli di questa unione</div>` + u.children.map((x) => miniPersonHtml(x)).join("")
        : `<div class="union-kids-none">Nessun figlio registrato con ${u.spouse ? escapeHtml(fullName(u.spouse)) : "questa unione"}.</div>`;
      block += `</div>`;
      html += block;
    }
    if (!parents.length && !siblings.length && !unions.length) html += `<p class="focus-none">Nessuna relazione registrata.</p>`;
    const body = document.getElementById("detailBody");
    body.innerHTML = html;
    body.querySelectorAll(".mini-person").forEach((row) => row.addEventListener("click", () => openDetail(row.dataset.id)));
  }

  // ============================================================ STATISTICHE & COMPLEANNI
  function computeGenerationsCount() {
    if (!state.persons.length) return 0;
    const g = buildGraph();
    const gen = {};
    state.persons.forEach((p) => (gen[p.id] = 0));
    for (let it = 0; it < state.persons.length + 5; it++) {
      let ch = false;
      // i coniugi stanno sulla stessa generazione (come nel disegno)
      for (const f of state.families) {
        if (f.husb && f.wife && g.byId[f.husb] && g.byId[f.wife]) {
          const m = Math.max(gen[f.husb], gen[f.wife]);
          if (gen[f.husb] !== m) { gen[f.husb] = m; ch = true; }
          if (gen[f.wife] !== m) { gen[f.wife] = m; ch = true; }
        }
      }
      for (const f of state.families) {
        const ps = [f.husb, f.wife].filter((x) => x && g.byId[x]);
        if (!ps.length) continue;
        const pg = Math.max(...ps.map((x) => gen[x]));
        for (const c of f.children) if (g.byId[c] && gen[c] <= pg) { gen[c] = pg + 1; ch = true; }
      }
      if (!ch) break;
    }
    let mx = 0; state.persons.forEach((p) => (mx = Math.max(mx, gen[p.id])));
    return mx + 1;
  }

  function upcomingBirthdays(days) {
    const today = new Date(); today.setHours(0, 0, 0, 0);
    const out = [];
    for (const p of state.persons) {
      if (!isLiving(p)) continue;
      const dm = dayMonthOf(p.birth); if (!dm) continue;
      let next = new Date(today.getFullYear(), dm.m - 1, dm.d);
      if (next < today) next = new Date(today.getFullYear() + 1, dm.m - 1, dm.d);
      const diff = Math.round((next - today) / 86400000);
      if (diff <= days) {
        const by = yearOf(p.birth);
        const turns = by != null ? next.getFullYear() - by : null;
        // Persone nate >105 anni fa senza data di morte: quasi certamente decedute
        // ma non registrate — meglio non mostrarle tra i compleanni.
        if (turns != null && turns > 105) continue;
        out.push({ p, next, diff, turns });
      }
    }
    out.sort((a, b) => a.diff - b.diff);
    return out;
  }

  // Anniversari di matrimonio nei prossimi `days` giorni: solo coppie con data di
  // matrimonio (giorno e mese riconoscibili) e con entrambi i coniugi in vita.
  function upcomingAnniversaries(days) {
    const today = new Date(); today.setHours(0, 0, 0, 0);
    const out = [];
    for (const f of state.families) {
      // Anniversari solo per matrimoni ancora in corso.
      if (unionType(f) !== "matrimonio" || unionStatus(f) === "ex") continue;
      const h = findPerson(f.husb), w = findPerson(f.wife);
      if (!h || !w || !isLiving(h) || !isLiving(w)) continue;
      const dm = dayMonthOf(f.marriageDate); if (!dm) continue;
      let next = new Date(today.getFullYear(), dm.m - 1, dm.d);
      if (next < today) next = new Date(today.getFullYear() + 1, dm.m - 1, dm.d);
      const diff = Math.round((next - today) / 86400000);
      if (diff > days) continue;
      const my = yearOf(f.marriageDate);
      const years = my != null ? next.getFullYear() - my : null;
      if (years != null && years > 90) continue;
      out.push({ h, w, next, diff, years });
    }
    out.sort((a, b) => a.diff - b.diff);
    return out;
  }

  // Schede da completare: prima quelle senza nome, poi quelle senza data di nascita.
  function incompletePersons() {
    const out = [];
    for (const p of state.persons) {
      const noName = !(p.first || "").trim() && !(p.last || "").trim();
      const noBirth = !(p.birth || "").trim();
      if (noName || noBirth) out.push({ p, noName, noBirth });
    }
    out.sort((a, b) => (b.noName - a.noName));
    return out;
  }

  function openStats() {
    const ps = state.persons;
    const male = ps.filter((p) => p.sex === "M").length;
    const female = ps.filter((p) => p.sex === "F").length;
    const living = ps.filter(isLiving).length;
    const unknownDates = ps.filter((p) => lifeStatus(p).key === "unknown").length;
    const assumedDead = ps.filter((p) => lifeStatus(p).key === "assumedDead").length;
    const surn = {};
    ps.forEach((p) => { const l = (p.last || "").trim(); if (l) surn[l] = (surn[l] || 0) + 1; });
    const top = Object.entries(surn).sort((a, b) => b[1] - a[1]).slice(0, 6);
    let oldest = null;
    ps.forEach((p) => { if (isLiving(p)) { const a = ageOf(p); if (a != null && (!oldest || a > oldest.a)) oldest = { p, a }; } });
    const bd = upcomingBirthdays(60);
    const fmt = new Intl.DateTimeFormat("it-IT", { day: "numeric", month: "long" });
    let html = `<div class="stats-grid">
      <div class="stat"><b>${ps.length}</b><span>persone</span></div>
      <div class="stat"><b>${state.families.length}</b><span>unioni</span></div>
      <div class="stat"><b>${ps.filter((p) => familiesAsSpouse(p.id).length > 1).length}</b><span>con più unioni</span></div>
      <div class="stat"><b>${computeGenerationsCount()}</b><span>generazioni</span></div>
      <div class="stat"><b>${living}</b><span>in vita</span></div>
      <div class="stat"><b>${male}</b><span>maschi</span></div>
      <div class="stat"><b>${female}</b><span>femmine</span></div>
    </div>`;
    if (oldest) html += `<p class="stats-line">Persona in vita più anziana: <strong>${escapeHtml(fullName(oldest.p))}</strong> (${escapeHtml(ageText(oldest.p, true))})</p>`;
    html += `<p class="stats-line stats-note">In vita = nato/a da meno di 105 anni e non segnalato/a deceduto/a. ${unknownDates} persone hanno date insufficienti (non conteggiate); ${assumedDead} nate da oltre 105 anni senza data di morte sono trattate come decedute.</p>`;
    if (top.length) html += `<div class="focus-sect"><h4>Cognomi più frequenti</h4>${top.map(([l, n]) => `<div class="stats-row"><span>${escapeHtml(l)}</span><b>${n}</b></div>`).join("")}</div>`;
    html += `<div class="focus-sect"><h4>Compleanni nei prossimi 60 giorni</h4>` +
      (bd.length
        ? bd.slice(0, 12).map((b) => miniPersonHtml(b.p, `${fmt.format(b.next)}${b.turns != null ? ` · compie ${b.turns}` : ""}${b.diff === 0 ? " · OGGI 🎂" : ""}`)).join("")
        : `<p class="focus-none">Nessun compleanno imminente (o date senza giorno e mese).</p>`) +
      `</div>`;
    const an = upcomingAnniversaries(60);
    html += `<div class="focus-sect"><h4>Anniversari di matrimonio nei prossimi 60 giorni</h4>` +
      (an.length
        ? an.slice(0, 12).map((a) => miniPersonHtml(a.h, `💍 con ${fullName(a.w)} · ${fmt.format(a.next)}${a.years != null ? ` · ${a.years} anni` : ""}${a.diff === 0 ? " · OGGI" : ""}`)).join("")
        : `<p class="focus-none">Nessun anniversario imminente (servono data di matrimonio e coniugi in vita: si inserisce dalla scheda, riga coniuge).</p>`) +
      `</div>`;
    const inc = incompletePersons();
    html += `<div class="focus-sect"><h4>Schede da completare (${inc.length})</h4>` +
      (inc.length
        ? inc.map((x) => miniPersonHtml(x.p, x.noName ? "senza nome" : "senza data di nascita").replace('class="mini-person"', 'class="mini-person" data-edit="1"')).join("")
        : `<p class="focus-none">Tutte le schede hanno nome e data di nascita 🎉</p>`) +
      `</div>`;
    const body = openModal("Statistiche", html);
    body.querySelectorAll(".mini-person").forEach((row) => row.addEventListener("click", () => {
      closeModal();
      const id = row.dataset.id;
      if (row.dataset.edit) { openDetail(id); return; } // schede da completare: scheda di lettura (modifica con la matita)
      if (lastLayout && lastLayout.pos[id]) centerOnPerson(id); else openFocus(id);
    }));
  }

  // ============================================================ CRONOLOGIA MODIFICHE
  function openHistory() {
    if (!ensureCanEdit()) return;
    const fmt = new Intl.DateTimeFormat("it-IT", { dateStyle: "short", timeStyle: "short" });
    const rows = historyLog.slice().reverse();
    const histHtml = rows.length
      ? rows.map((h) => `<div class="hist-row"><span class="hist-when">${fmt.format(new Date(h.t))}</span><span class="hist-who">${escapeHtml(h.who || "?")}</span><span class="hist-what">${escapeHtml(h.a || "")}</span></div>`).join("")
      : `<p class="focus-none">Nessuna modifica registrata finora. Da adesso ogni modifica verrà annotata qui, con nome e data.</p>`;
    const html = `<div class="focus-actions" style="justify-content:flex-start;margin-bottom:8px"><button class="btn btn-primary" id="histUndo">↩️ Annulla ultima modifica</button></div>` +
      `<div class="focus-sect"><h4>Ultime modifiche</h4>${histHtml}</div>` +
      `<div class="focus-sect"><h4>Versioni salvate (backup automatico)</h4><div id="verList"><p class="focus-none">Caricamento…</p></div></div>`;
    const body = openModal("Cronologia modifiche", html);
    const ub = body.querySelector("#histUndo"); if (ub) ub.addEventListener("click", undoLastChange);
    updateUndoState();

    // Elenco versioni caricato in modo asincrono da Firestore (sottocollezione versions).
    listRecentVersions().then((versions) => {
      const el = $("#modalBody #verList");
      if (!el) return; // la modale è stata chiusa o sostituita nel frattempo
      if (!versions.length) {
        el.innerHTML = `<p class="focus-none">Ancora nessuna versione salvata: verranno create automaticamente dai prossimi salvataggi.</p>`;
        return;
      }
      el.innerHTML = versions.map((v, i) => {
        const when = v.savedAt && v.savedAt.toDate ? fmt.format(v.savedAt.toDate()) : "—";
        return `<div class="ver-row">
          <span class="ver-when">${when}</span>
          <span class="ver-who">${escapeHtml(v.who || "?")}</span>
          <span class="ver-what">${escapeHtml(v.what || "")} · ${(v.persons || []).length} persone</span>
          <button class="btn btn-sm" data-idx="${i}">Ripristina</button>
        </div>`;
      }).join("");
      el.querySelectorAll("button[data-idx]").forEach((btn) => {
        btn.addEventListener("click", () => restoreVersion(versions[+btn.dataset.idx]));
      });
    });
  }

  // ============================================================ SELEZIONE MULTIPLA
  let selectMode = false;
  const selected = new Set();

  function enterSelectMode() {
    if (pathMode) exitPathMode();
    selectMode = true; selected.clear();
    viewportEl.classList.add("selecting");
    $("#btnSelect").classList.add("active");
    $("#selectBar").hidden = false;
    cardsEl.querySelectorAll(".card").forEach((c) => c.classList.add("selectable"));
    updateSelectBar();
    showToast("Clicca le persone da eliminare, poi «Elimina selezionate»", 5000);
  }
  function exitSelectMode() {
    selectMode = false; selected.clear();
    viewportEl.classList.remove("selecting");
    $("#btnSelect").classList.remove("active");
    $("#selectBar").hidden = true;
    cardsEl.querySelectorAll(".card").forEach((c) => {
      c.classList.remove("selectable", "selected");
      const chk = c.querySelector(".sel-check"); if (chk) chk.remove();
    });
  }
  function updateSelectBar() {
    const n = selected.size;
    $("#selectCount").textContent = n === 1 ? "1 selezionata" : `${n} selezionate`;
    $("#btnSelectDelete").disabled = n === 0;
  }
  function toggleSelect(id) {
    const el = cardsEl.querySelector(`.card[data-id="${id}"]`);
    if (selected.has(id)) {
      selected.delete(id);
      if (el) { el.classList.remove("selected"); const c = el.querySelector(".sel-check"); if (c) c.remove(); }
    } else {
      selected.add(id);
      if (el) {
        el.classList.add("selected");
        if (!el.querySelector(".sel-check")) { const c = document.createElement("span"); c.className = "sel-check"; c.textContent = "✓"; el.appendChild(c); }
      }
    }
    updateSelectBar();
  }
  function selectAllVisible() {
    if (!lastLayout) return;
    for (const id in lastLayout.pos) if (!selected.has(id)) toggleSelect(id);
    updateSelectBar();
  }
  function deleteSelected() {
    if (!selected.size) return;
    if (!ensureCanEdit()) return;
    const ids = [...selected];
    const names = ids.map((id) => fullName(findPerson(id) || {})).filter(Boolean);
    const preview = names.slice(0, 8).join(", ") + (names.length > 8 ? `, … (+${names.length - 8})` : "");
    if (!confirm(`Eliminare definitivamente ${ids.length} person${ids.length === 1 ? "a" : "e"}?\n\n${preview}\n\nL'operazione non è reversibile (fai prima un Backup se non sei sicuro).`)) return;
    const idset = new Set(ids);
    state.persons.filter((p) => idset.has(p.id) && p.photo).forEach((p) => deletePhotoBestEffort(p.photo));
    state.persons = state.persons.filter((p) => !idset.has(p.id));
    for (const f of state.families) {
      if (idset.has(f.husb)) f.husb = null;
      if (idset.has(f.wife)) f.wife = null;
      f.children = f.children.filter((c) => !idset.has(c));
    }
    state.families = state.families.filter((f) => f.husb || f.wife || f.children.length);
    save(`Eliminate ${ids.length} persone: ${names.slice(0, 5).join(", ")}${names.length > 5 ? "…" : ""}`);
    exitSelectMode();
    render();
    showToast(`${ids.length} persone eliminate ✓`);
  }

  // ============================================================ PERCORSO DI PARENTELA
  let pathMode = false, pathSel = [];
  function enterPathMode() {
    pathMode = true; pathSel = [];
    $("#btnPath").classList.add("active");
    showToast("Clicca due persone per vedere il loro legame di parentela", 6000);
  }
  function exitPathMode() {
    pathMode = false; pathSel = [];
    $("#btnPath").classList.remove("active");
    cardsEl.querySelectorAll(".card").forEach((c) => c.classList.remove("dim", "path-on", "path-sel"));
    const ov = linksEl.querySelector("#pathOverlay"); if (ov) ov.remove();
  }
  function selectForPath(id) {
    if (pathSel.includes(id)) return;
    pathSel.push(id);
    const el = cardsEl.querySelector(`.card[data-id="${id}"]`);
    if (el) el.classList.add("path-sel");
    if (pathSel.length === 2) showPath(pathSel[0], pathSel[1]);
  }
  function showPath(a, b) {
    const g = buildGraph();
    const visible = (id) => lastLayout && lastLayout.pos[id];
    const prev = { [a]: null };
    const q = [a];
    while (q.length && !(b in prev)) {
      const n = q.shift();
      for (const m of [...g.parent[n], ...g.child[n], ...g.spouse[n]]) {
        if (m in prev || !visible(m)) continue;
        prev[m] = n; q.push(m);
      }
    }
    if (!(b in prev)) { showToast("Nessun percorso visibile tra le due persone"); exitPathMode(); return; }
    const path = []; let cur = b;
    while (cur != null) { path.push(cur); cur = prev[cur]; }
    const inPath = new Set(path);
    cardsEl.querySelectorAll(".card").forEach((c) => c.classList.toggle("dim", !inPath.has(c.dataset.id)));
    path.forEach((id) => { const el = cardsEl.querySelector(`.card[data-id="${id}"]`); if (el) { el.classList.add("path-on"); el.classList.remove("path-sel"); } });
    const NS = "http://www.w3.org/2000/svg";
    const gEl = document.createElementNS(NS, "g");
    gEl.setAttribute("id", "pathOverlay");
    for (let i = 0; i + 1 < path.length; i++) {
      const p1 = lastLayout.pos[path[i]], p2 = lastLayout.pos[path[i + 1]];
      const l = document.createElementNS(NS, "line");
      l.setAttribute("x1", p1.x + CARD_W / 2); l.setAttribute("y1", p1.y + CARD_H / 2);
      l.setAttribute("x2", p2.x + CARD_W / 2); l.setAttribute("y2", p2.y + CARD_H / 2);
      l.setAttribute("class", "path-line");
      gEl.appendChild(l);
    }
    linksEl.appendChild(gEl);
    showToast(`Legame trovato: ${path.length - 1} passaggi · premi Esc per uscire`, 7000);
  }

  // ============================================================ ESPORTA PNG
  function roundRectPath(ctx, x, y, w, h, r) {
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
  }
  function wrapText(ctx, text, maxW) {
    const words = String(text).split(/\s+/).filter(Boolean);
    const lines = [];
    let cur = "";
    for (const w of words) {
      const t = cur ? cur + " " + w : w;
      if (!cur || ctx.measureText(t).width <= maxW) cur = t;
      else { lines.push(cur); cur = w; if (lines.length === 2) break; }
    }
    if (lines.length < 2 && cur) lines.push(cur);
    return lines.slice(0, 2).map((ln) => {
      if (ctx.measureText(ln).width <= maxW) return ln;
      while (ln.length && ctx.measureText(ln + "…").width > maxW) ln = ln.slice(0, -1);
      return ln + "…";
    });
  }
  // Stampa / PDF: apre l'immagine dell'albero in una pagina pronta per la stampa
  // (adattata al foglio, orizzontale). Dalla finestra di stampa si può scegliere
  // "Salva come PDF". Usa lo stesso disegno dell'export PNG.
  function openPrintWindow(imgUrl) {
    const w = window.open("", "_blank");
    if (!w) { showToast("Il browser ha bloccato la finestra di stampa: consenti i popup per questo sito.", 6000); return; }
    w.document.write(`<!DOCTYPE html><html><head><meta charset="utf-8"><title>Albero Genealogico</title>
<style>@page{size:A4 landscape;margin:8mm}html,body{margin:0;background:#fff}img{display:block;max-width:100%;max-height:100vh;margin:auto}</style></head>
<body><img src="${imgUrl}" onload="setTimeout(function(){window.print()},300)"></body></html>`);
    w.document.close();
  }

  async function exportPNG(testOnly, asPrint) {
    if (!lastLayout || !lastLayout.width) { alert("Niente da esportare."); return null; }
    const layout = lastLayout;
    const PAD = 50;
    const S = layout.width > 5000 ? 1.5 : 2;
    const W = Math.ceil((layout.width + PAD * 2) * S);
    const H = Math.ceil((layout.height + PAD * 2 + 24) * S);
    const canvas = document.createElement("canvas");
    canvas.width = W; canvas.height = H;
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#f2f5f7"; ctx.fillRect(0, 0, W, H);
    ctx.save(); ctx.scale(S, S); ctx.translate(PAD, PAD);

    // connettori
    ctx.strokeStyle = "#9aa7b2"; ctx.lineWidth = 2; ctx.lineCap = "round";
    for (const s of layout.segs || []) { ctx.beginPath(); ctx.moveTo(s.x1, s.y1); ctx.lineTo(s.x2, s.y2); ctx.stroke(); }

    // pre-carica le foto (ora su Firebase Storage, quindi "cross-origin": serve
    // crossOrigin="anonymous" perché il canvas possa poi essere esportato in PNG)
    const imgs = {};
    let photoLoadFailed = false;
    await Promise.all(state.persons.filter((p) => layout.pos[p.id] && p.photo).map((p) => new Promise((res) => {
      const im = new Image();
      im.crossOrigin = "anonymous";
      im.onload = () => { imgs[p.id] = im; res(); };
      im.onerror = () => { photoLoadFailed = true; res(); };
      im.src = p.photo;
    })));

    const COLORS = { M: ["#36a9d6", "#f3fbfe"], F: ["#e98aa6", "#fef6f8"], U: ["#b8c2cc", "#f7f9fb"] };
    for (const p of state.persons) {
      const pp = layout.pos[p.id]; if (!pp) continue;
      const [bc, bg] = COLORS[p.sex === "M" || p.sex === "F" ? p.sex : "U"];
      roundRectPath(ctx, pp.x, pp.y, CARD_W, CARD_H, 10);
      ctx.fillStyle = bg; ctx.fill();
      ctx.strokeStyle = bc; ctx.lineWidth = 2; ctx.stroke();
      // avatar
      const ax = pp.x + 8 + 23, ay = pp.y + CARD_H / 2, ar = 21;
      ctx.save();
      ctx.beginPath(); ctx.arc(ax, ay, ar, 0, Math.PI * 2); ctx.clip();
      if (imgs[p.id]) {
        const im = imgs[p.id];
        const k = Math.max((ar * 2) / im.width, (ar * 2) / im.height);
        ctx.drawImage(im, ax - (im.width * k) / 2, ay - (im.height * k) / 2, im.width * k, im.height * k);
      } else {
        ctx.fillStyle = p.sex === "M" ? "#e2f3fb" : p.sex === "F" ? "#fce8ee" : "#e8edf1";
        ctx.fillRect(ax - ar, ay - ar, ar * 2, ar * 2);
        ctx.font = "20px sans-serif"; ctx.textAlign = "center"; ctx.textBaseline = "middle";
        ctx.fillText(p.sex === "F" ? "👩" : p.sex === "M" ? "👨" : "👤", ax, ay + 1);
      }
      ctx.restore();
      // testo
      const tx = pp.x + 8 + 46 + 8, maxW = CARD_W - (8 + 46 + 8) - 8;
      ctx.textAlign = "left"; ctx.textBaseline = "alphabetic";
      ctx.fillStyle = "#2c3e50"; ctx.font = "700 12px 'Segoe UI', sans-serif";
      const lines = wrapText(ctx, fullName(p), maxW);
      const d = formatDates(p);
      let ty = pp.y + (lines.length > 1 ? 24 : (d ? 28 : 36));
      for (const ln of lines) { ctx.fillText(ln, tx, ty); ty += 14; }
      if (d) { ctx.fillStyle = "#8795a1"; ctx.font = "10px 'Segoe UI', sans-serif"; ctx.fillText(d, tx, pp.y + CARD_H - 11); }
      if (!p.deceased && !p.death) {
        ctx.beginPath(); ctx.arc(pp.x + CARD_W - 11, pp.y + 11, 4, 0, Math.PI * 2);
        ctx.fillStyle = "#46c07a"; ctx.fill();
        ctx.strokeStyle = "#fff"; ctx.lineWidth = 1.5; ctx.stroke();
      }
    }

    ctx.fillStyle = "#8795a1"; ctx.font = "12px 'Segoe UI', sans-serif"; ctx.textAlign = "left";
    ctx.fillText("Albero Genealogico Caroti Ghelli — " + new Date().toLocaleDateString("it-IT"), 0, layout.height + PAD - 4);
    ctx.restore();

    if (testOnly) return { w: W, h: H };
    try {
      canvas.toBlob((blob) => {
        if (!blob) {
          // Canvas "contaminato": una foto è stata caricata da Storage senza permesso
          // CORS. Non è un bug dei dati, va configurato il CORS del bucket (vedi README).
          showToast("Impossibile includere le foto nel PNG (CORS non configurato su Storage). Riprova senza foto o configura il CORS.", 6000);
          return;
        }
        const url = URL.createObjectURL(blob);
        if (asPrint) { openPrintWindow(url); return; }
        const a = document.createElement("a");
        a.href = url; a.download = "albero-genealogico.png";
        document.body.appendChild(a); a.click(); a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 2000);
        showToast(photoLoadFailed ? "PNG scaricato ✓ (qualche foto non è stata caricata)" : "PNG scaricato ✓");
      }, "image/png");
    } catch (e) {
      console.warn("Esportazione PNG fallita (probabile canvas contaminato da CORS)", e);
      showToast("Impossibile esportare il PNG con le foto (CORS non configurato su Storage).", 6000);
    }
    return null;
  }

  // La toolbar può andare su più righe (mobile): tieni l'albero subito sotto
  // (più l'eventuale banner "modalità test", se presente)
  function fixViewportTop() {
    const tb = document.querySelector(".toolbar");
    const banner = document.getElementById("testBanner");
    const bannerH = banner && !banner.hidden ? banner.offsetHeight : 0;
    if (tb) viewportEl.style.top = (tb.offsetHeight + bannerH) + "px";
  }

  // ============================================================ EVENTI UI
  function bindUI() {
    // Tema chiaro/scuro e ricerca a icona su mobile
    initTheme();
    const themeBtn = $("#btnTheme"); if (themeBtn) themeBtn.addEventListener("click", toggleTheme);
    const stoggle = $("#searchToggle"), swrap = document.querySelector(".search-wrap");
    if (stoggle && swrap) stoggle.addEventListener("click", () => { const open = swrap.classList.toggle("open"); if (open) { const b = $("#searchBox"); if (b) setTimeout(() => b.focus(), 30); } });
    // Menu "⋯" (mobile): raccoglie le azioni secondarie della toolbar. Su desktop
    // il pulsante è nascosto via CSS e questo codice non ha alcun effetto visibile.
    const moreToggle = $("#btnMoreToggle"), moreMenu = $("#moreMenu");
    if (moreToggle && moreMenu) {
      moreToggle.addEventListener("click", (e) => { e.stopPropagation(); moreMenu.classList.toggle("open"); });
      moreMenu.addEventListener("click", (e) => { if (e.target.closest("button, label")) moreMenu.classList.remove("open"); });
      document.addEventListener("keydown", (e) => { if (e.key === "Escape") moreMenu.classList.remove("open"); });
      document.addEventListener("click", (e) => {
        if (moreMenu.classList.contains("open") && !moreMenu.contains(e.target) && e.target !== moreToggle) moreMenu.classList.remove("open");
      });
    }
    $("#btnAdd").addEventListener("click", () => {
      if (!ensureCanEdit()) return;
      const p = createPerson({ first: "Nuova", last: "Persona" });
      save("Aggiunta una nuova persona"); render(); openEditor(p.id);
    });
    $("#editorClose").addEventListener("click", closeEditor);
    $("#overlay").addEventListener("click", closeEditor);
    $("#btnCancel").addEventListener("click", closeEditor);
    // Matita e ℹ sono pulsanti (role=button): Invio/Spazio attivano la loro azione.
    cardsEl.addEventListener("keydown", (e) => {
      const btn = e.target.closest && e.target.closest(".edit-pencil, .info-card");
      if (!btn || (e.key !== "Enter" && e.key !== " ")) return;
      const card = btn.closest(".card");
      if (!card) return;
      e.preventDefault(); e.stopPropagation();
      if (btn.classList.contains("edit-pencil")) openEditor(card.dataset.id); else openDetail(card.dataset.id);
    });
    $("#btnSave").addEventListener("click", () => saveCurrent(false));
    dateHelpersSync = [setupDateHelper("fBirth"), setupDateHelper("fDeath")];
    $("#fSourceType").addEventListener("change", updateSourceBadge);
    $("#fBirth").addEventListener("input", (e) => { $("#fBirthHint").hidden = looksLikeValidDate(e.target.value); });
    $("#fDeath").addEventListener("input", (e) => { $("#fDeathHint").hidden = looksLikeValidDate(e.target.value); });
    $("#btnDelete").addEventListener("click", () => {
      const p = findPerson(editingId);
      if (p && confirm(`Eliminare definitivamente "${fullName(p)}"?`)) { deletePerson(editingId); closeEditor(); }
    });
    $("#relAddPartner").addEventListener("click", () => { saveCurrent(true); openRelationChoice("partner", editingId); });
    $("#relAddChild").addEventListener("click", () => { saveCurrent(true); openRelationChoice("child", editingId); });
    $("#relAddParents").addEventListener("click", () => { saveCurrent(true); openRelationChoice("parents", editingId); });
    $("#photoInput").addEventListener("change", (e) => {
      const file = e.target.files[0]; if (!file) return;
      const personId = editingId; // per verificare, al termine, che l'editor sia ancora sulla stessa persona
      const reader = new FileReader();
      reader.onload = async () => {
        const el = $("#photoPreview");
        el.style.backgroundImage = ""; el.textContent = "⏳";
        try {
          const compressed = await compressPhoto(reader.result);
          const url = await uploadPhoto(personId, compressed);
          if (editingId !== personId) return; // l'editor è stato chiuso/cambiato nel frattempo
          tempPhoto = url; updatePhotoPreview();
        } catch (err) {
          console.warn("Caricamento foto fallito", err);
          if (editingId === personId) updatePhotoPreview();
          alert("Impossibile caricare la foto (verifica la connessione). La persona verrà salvata senza foto.");
        }
      };
      reader.readAsDataURL(file); e.target.value = "";
    });
    $("#photoRemove").addEventListener("click", () => { tempPhoto = null; updatePhotoPreview(); });
    $("#fileGedcom").addEventListener("change", (e) => {
      const file = e.target.files[0]; if (!file) return;
      const reader = new FileReader();
      reader.onload = () => importGedcomText(reader.result);
      reader.readAsText(file, "UTF-8"); e.target.value = "";
    });
    $("#btnExportGed").addEventListener("click", () => {
      downloadFile("albero-genealogico.ged", window.GEDCOM.export(state), "text/plain;charset=utf-8");
    });
    $("#btnExportJson").addEventListener("click", () => {
      downloadFile("albero-backup.json", JSON.stringify({ state, seq }, null, 2), "application/json");
    });
    $("#fileJson").addEventListener("change", (e) => {
      const file = e.target.files[0]; if (!file) return;
      const reader = new FileReader();
      reader.onload = () => {
        if (!ensureCanEdit()) return;
        try {
          const d = JSON.parse(reader.result);
          if (d.state && Array.isArray(d.state.persons)) { state = d.state; seq = d.seq || 20; ensurePersonSources(); save("Ripristinato da backup JSON"); render(); fitToScreen(); }
          else alert("File di backup non valido.");
        } catch { alert("Impossibile leggere il JSON."); }
      };
      reader.readAsText(file); e.target.value = "";
    });
    $("#btnReset").addEventListener("click", () => {
      if (!ensureCanEdit()) return;
      const word = prompt("Questa operazione cancella TUTTO l'albero.\nFai prima un Backup.\n\nScrivi SVUOTA per confermare.");
      if ((word || "").trim().toUpperCase() !== "SVUOTA") return;
      if (!confirm("Conferma definitiva: cancellare tutte le persone e famiglie?")) return;
      state = { persons: [], families: [] }; seq = 1; save("Svuotato l'intero albero"); render();
    });

    // Nuove funzioni
    $("#btnThemeMenu").addEventListener("click", toggleTheme);
    $("#btnStats").addEventListener("click", openStats);
    $("#btnPlaces").addEventListener("click", openPlacesTimeline);
    $("#btnToVerify").addEventListener("click", openToVerify);
    $("#btnDupes").addEventListener("click", openDuplicatesPanel);
    $("#btnMerge").addEventListener("click", startMergeFlow);
    $("#btnChecks").addEventListener("click", openChecks);
    $("#btnUndo").addEventListener("click", undoLastChange);
    $("#btnHistory").addEventListener("click", openHistory);
    $("#btnPng").addEventListener("click", () => exportPNG());
    $("#btnPrint").addEventListener("click", () => exportPNG(false, true));
    $("#btnPath").addEventListener("click", () => { if (pathMode) exitPathMode(); else enterPathMode(); });
    $("#btnKin").addEventListener("click", openKinship);
    $("#btnSelect").addEventListener("click", () => { if (selectMode) exitSelectMode(); else enterSelectMode(); });
    $("#btnSelectCancel").addEventListener("click", exitSelectMode);
    $("#btnSelectDelete").addEventListener("click", deleteSelected);
    $("#btnSelectAllVisible").addEventListener("click", selectAllVisible);

    // Modalità di visualizzazione + minimappa
    updateUndoState();
    document.querySelectorAll("#viewModes .vm").forEach((b) => b.addEventListener("click", () => setViewMode(b.dataset.mode)));
    $("#focusLabel").addEventListener("click", () => { if (viewState.focusId) centerOnPerson(viewState.focusId, true); });
    const mm = $("#minimapCanvas");
    if (mm) {
      let mmDrag = false;
      mm.addEventListener("mousedown", (e) => { mmDrag = true; minimapPan(e); });
      window.addEventListener("mousemove", (e) => { if (mmDrag) minimapPan(e); });
      window.addEventListener("mouseup", () => { mmDrag = false; });
    }
    // Minimappa richiudibile; su telefono è nascosta (ridotta al solo pulsante) di default.
    const mmEl = $("#minimap"), mmBtn = $("#minimapToggle");
    if (mmEl && mmBtn) {
      const MM_KEY = "albero-mm-collapsed";
      const applyMM = (collapsed) => {
        mmEl.classList.toggle("collapsed", collapsed);
        document.body.classList.toggle("minimap-open", !collapsed);
        mmBtn.setAttribute("aria-expanded", String(!collapsed));
        const chev = mmBtn.querySelector(".mm-chev"); if (chev) chev.textContent = collapsed ? "▸" : "▾";
        if (!collapsed) drawMinimap();
      };
      let collapsed;
      try { const s = localStorage.getItem(MM_KEY); collapsed = s === null ? window.innerWidth <= 700 : s === "1"; } catch (_) { collapsed = window.innerWidth <= 700; }
      applyMM(collapsed);
      mmBtn.addEventListener("click", () => {
        const next = !mmEl.classList.contains("collapsed");
        applyMM(next);
        try { localStorage.setItem(MM_KEY, next ? "1" : "0"); } catch (_) {}
      });
    }
    // Legenda richiudibile, con pulsante di chiusura e trascinabile per non coprire le carte.
    const lg = $("#legend"), lgBtn = $("#legendToggle"), lgClose = $("#legendClose");
    if (lg && lgBtn) {
      const setLegend = (collapsed) => {
        lg.classList.toggle("collapsed", collapsed);
        lgBtn.textContent = collapsed ? "Legenda ▾" : "Legenda ▴";
        // Dopo il trascinamento, alla chiusura torna nella posizione iniziale.
        if (collapsed) { lg.style.left = ""; lg.style.top = ""; lg.style.bottom = ""; }
      };
      // La legenda chiusa è un piccolo pulsante: la si può anche trascinare via
      // dalle carte, con un clic normale che invece apre/chiude la legenda.
      let lgDrag = null, lgMoved = false, suppressToggle = false;
      lgBtn.addEventListener("pointerdown", (e) => {
        if (e.button && e.button !== 0) return;
        const r = lg.getBoundingClientRect(), vr = viewportEl.getBoundingClientRect();
        lgDrag = { sx: e.clientX, sy: e.clientY, ox: r.left - vr.left, oy: r.top - vr.top, vr };
        lgMoved = false;
        try { lgBtn.setPointerCapture(e.pointerId); } catch (_) {}
      });
      lgBtn.addEventListener("pointermove", (e) => {
        if (!lgDrag) return;
        const dx = e.clientX - lgDrag.sx, dy = e.clientY - lgDrag.sy;
        if (!lgMoved && Math.abs(dx) + Math.abs(dy) < 5) return;
        lgMoved = true;
        const maxL = lgDrag.vr.width - lg.offsetWidth - 4, maxT = lgDrag.vr.height - lg.offsetHeight - 4;
        lg.style.left = Math.max(4, Math.min(maxL, lgDrag.ox + dx)) + "px";
        lg.style.top = Math.max(4, Math.min(maxT, lgDrag.oy + dy)) + "px";
        lg.style.bottom = "auto";
      });
      const endLgDrag = (e) => {
        if (!lgDrag) return;
        lgDrag = null;
        if (lgMoved) suppressToggle = true;
        try { lgBtn.releasePointerCapture(e.pointerId); } catch (_) {}
      };
      lgBtn.addEventListener("pointerup", endLgDrag);
      lgBtn.addEventListener("pointercancel", endLgDrag);
      lgBtn.addEventListener("click", () => {
        if (suppressToggle) { suppressToggle = false; return; }
        setLegend(!lg.classList.contains("collapsed"));
      });
      if (lgClose) lgClose.addEventListener("click", () => setLegend(true));
      document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !lg.classList.contains("collapsed")) setLegend(true); });
      document.addEventListener("click", (e) => { if (!lg.classList.contains("collapsed") && !lg.contains(e.target)) setLegend(true); });
      const head = lg.querySelector(".legend-head");
      if (head) {
        let drag = null;
        head.addEventListener("pointerdown", (e) => {
          if (e.target === lgClose) return;
          const r = lg.getBoundingClientRect(), vr = viewportEl.getBoundingClientRect();
          drag = { dx: e.clientX - r.left, dy: e.clientY - r.top, vr };
          lg.style.left = (r.left - vr.left) + "px";
          lg.style.top = (r.top - vr.top) + "px";
          lg.style.bottom = "auto";
          lg.classList.add("dragging");
          head.setPointerCapture(e.pointerId);
        });
        head.addEventListener("pointermove", (e) => {
          if (!drag) return;
          const maxL = drag.vr.width - lg.offsetWidth - 4, maxT = drag.vr.height - lg.offsetHeight - 4;
          lg.style.left = Math.max(4, Math.min(maxL, e.clientX - drag.vr.left - drag.dx)) + "px";
          lg.style.top = Math.max(4, Math.min(maxT, e.clientY - drag.vr.top - drag.dy)) + "px";
        });
        const endDrag = (e) => { if (!drag) return; drag = null; lg.classList.remove("dragging"); try { head.releasePointerCapture(e.pointerId); } catch (_) {} };
        head.addEventListener("pointerup", endDrag);
        head.addEventListener("pointercancel", endDrag);
      }
    }
    // Controlli zoom
    const zi = $("#zoomIn"), zo = $("#zoomOut"), zf = $("#zoomFit"), zg = $("#zoomFocus");
    if (zi) zi.addEventListener("click", () => zoomCenter(1.2));
    if (zo) zo.addEventListener("click", () => zoomCenter(1 / 1.2));
    if (zf) zf.addEventListener("click", () => fitToScreen(true));
    if (zg) zg.addEventListener("click", goHome);
    const bh = $("#btnHome");
    if (bh) bh.addEventListener("click", goHome);
    // Recupero da errore di disegno
    const loadingRetry = $("#treeLoadingRetry");
    if (loadingRetry) loadingRetry.addEventListener("click", () => { loadingRetry.disabled = true; location.reload(); });
    const rRetry = $("#renderRetry"), rPrincipal = $("#renderPrincipal");
    if (rRetry) rRetry.addEventListener("click", () => { const b = $("#renderError"); if (b) b.hidden = true; render(true); const pid = viewState.focusId; if (pid) centerOnPerson(pid, true); else fitToScreen(true); });
    if (rPrincipal) rPrincipal.addEventListener("click", () => { const b = $("#renderError"); if (b) b.hidden = true; goHome(); });
    $("#modalClose").addEventListener("click", closeModal);
    // Scheda persona: chiusura con X, clic fuori (overlay) o tasto Esc.
    $("#detailClose").addEventListener("click", closeDetail);
    $("#detailOverlay").addEventListener("click", closeDetail);
    // Azioni della scheda: footer sempre visibile (non vengono tagliate dal contenuto).
    $("#detailCenter").addEventListener("click", () => { const id = detailId; if (!id) return; closeDetail(); centerOnPerson(id, true); });
    $("#detailAddPartner").addEventListener("click", () => { const id = detailId; if (!id) return; openRelationChoice("partner", id); });
    $("#detailExplore").addEventListener("click", () => { const id = detailId; if (!id) return; closeDetail(); viewState.focusId = id; setViewMode("descendants", true); });
    document.addEventListener("keydown", (e) => { const d = document.getElementById("detail"); if (e.key === "Escape" && d && !d.hidden) closeDetail(); });
    $("#modal").addEventListener("click", (e) => { if (e.target.id === "modal") closeModal(); });
    bindSearch();

    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        if (!$("#modal").hidden) { closeModal(); return; }
        if (selectMode) { exitSelectMode(); return; }
        if (pathMode) { exitPathMode(); return; }
        if (!$("#editor").hidden) closeEditor();
        return;
      }
      if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && !$("#editor").hidden) saveCurrent(false);
    });
    window.addEventListener("resize", () => { fixViewportTop(); applyTransform(); updateViewChrome(); });
  }

  // ============================================================ AVVIO
  function init() {
    if (!PHOTOS_ENABLED) { const pr = document.querySelector(".photo-row"); if (pr) pr.hidden = true; }
    if (TREE_DOC_ID === "test") { const b = $("#testBanner"); if (b) b.hidden = false; document.title = "🧪 TEST — " + document.title; }
    bindUI();
    setupPanZoom();
    loadView();
    loadLineage();
    loadViewState();
    fixViewportTop();
    // L'header può cambiare altezza (login, wrap su telefono): ricalcola il top del canvas.
    if (window.ResizeObserver) { try { new ResizeObserver(() => fixViewportTop()).observe(document.querySelector(".toolbar")); } catch (_) {} }
    initAuth();
    // Disegna subito l'ultima copia locale (se c'è) e mostra l'indicatore finché
    // non arrivano i dati aggiornati dal server.
    const cached = readTreeCache();
    if (cached) {
      state = { persons: cached.persons, families: cached.families };
      seq = typeof cached.seq === "number" ? cached.seq : 1;
      ensurePersonSources();
      paintedFromCache = true;
      render();
      if (viewState.mode === "all") startAllView();
      else if (viewState.focusId) centerOnPerson(viewState.focusId);
    }
    showTreeLoading(!!cached);
    startListening();
    window.__exportPNG = exportPNG; // usato solo per le verifiche automatiche
  }

  document.addEventListener("DOMContentLoaded", init);
})();
