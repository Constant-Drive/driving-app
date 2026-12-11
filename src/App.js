import { useState, useEffect, useRef } from "react";
import { db } from "./firebase";
import { doc, getDoc, setDoc, deleteField } from "firebase/firestore";
import { getAuth, GoogleAuthProvider, signInWithPopup, onAuthStateChanged, signOut } from "firebase/auth";
import { QUESTIONS } from "./questions";

const DATA_DOC = doc(db, "app", "data");
const VISITS_DOC = doc(db, "app", "visits");
const SOUND_DOC = doc(db, "app", "sound");
const FUEL_DOC = doc(db, "app", "fuel"); // { days: { "YYYY-MM-DD": { petrol, lpg } } }
const MAX_SOUND_BYTES = 700 * 1024; // Firestore document limit is 1MB (base64 adds ~33%)
const auth = getAuth();

// Anonymous per-browser id, kept in localStorage (used only for the visit log)
function getDeviceId() {
  try {
    let id = localStorage.getItem("driveDeviceId");
    if (!id) {
      id = "d" + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
      localStorage.setItem("driveDeviceId", id);
    }
    return id;
  } catch (e) { return "d-nostorage"; }
}

function describeDevice() {
  const ua = navigator.userAgent || "";
  let os = "Άγνωστο";
  if (/Android/i.test(ua)) os = "Android";
  else if (/iPhone/i.test(ua)) os = "iPhone";
  else if (/iPad/i.test(ua)) os = "iPad";
  else if (/Windows/i.test(ua)) os = "Windows";
  else if (/Mac OS X|Macintosh/i.test(ua)) os = "Mac";
  else if (/Linux/i.test(ua)) os = "Linux";
  let br = "Browser";
  if (/SamsungBrowser/i.test(ua)) br = "Samsung Internet";
  else if (/Edg\//i.test(ua)) br = "Edge";
  else if (/OPR\/|Opera/i.test(ua)) br = "Opera";
  else if (/Firefox|FxiOS/i.test(ua)) br = "Firefox";
  else if (/CriOS|Chrome/i.test(ua)) br = "Chrome";
  else if (/Safari/i.test(ua)) br = "Safari";
  return os + " • " + br;
}
const QUESTION_CATS = [...new Set(QUESTIONS.map(q => q.c))];

const foldGreek = (t) => (t || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();

function shuffleArr(arr) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

const DEFAULT_EXERCISES = [
  "Εκκίνηση / Στάση","Στροφές","Παρκάρισμα παράλληλο","Παρκάρισμα κάθετο",
  "Αντίστροφη","Κυκλικός κόμβος","Εθνική / Ταχύτητα","Προτεραιότητα / Σήματα",
  "Νυχτερινή οδήγηση","Αλλαγή λωρίδας","Φρενάρισμα έκτακτης ανάγκης","Κεκλιμένο επίπεδο",
].map(n => ({ name: n, reqNew: false, reqRetrain: false }));
const DEFAULT_ROUTES = [
  "Κέντρο πόλης","Αυτοκινητόδρομος","Παραλιακή","Ορεινή διαδρομή","Σχολικές ζώνες",
].map(n => ({ name: n, reqNew: false, reqRetrain: false }));

const OTHER_INSTRUCTORS = ["Ηλίας", "Αλέξης", "Γιώργος"];
const OTHER_LESSON_MINUTES = 90; // διάρκεια που υπολογίζεται για κάθε μάθημα με άλλον δάσκαλο

const DEFAULT_PHRASES = [
  "Έλεγξε τους καθρέφτες",
  "Βάλε φλας",
  "Μείωσε ταχύτητα",
  "Κράτα αποστάσεις",
  "Έλεγξε τυφλό σημείο",
  "Προτεραιότητα",
  "Χέρια στο τιμόνι",
  "Πρόσεξε τα σήματα",
].map(t => ({ text: t, mode: "voice", sound: "horn" }));

function normalizePhrases(arr) {
  if (!arr) return [];
  return arr.map(p => typeof p === "string"
    ? { text: p, mode: "voice", sound: "horn" }
    : { text: p.text, mode: p.mode || "voice", sound: p.sound || "horn" });
}

function today() {
  const d = new Date();
  const off = d.getTimezoneOffset();
  return new Date(d.getTime() - off * 60000).toISOString().slice(0, 10);
}

// Normalize old string-array data to {name, reqNew, reqRetrain} objects
function normalizeList(arr) {
  if (!arr) return [];
  return arr.map(it => typeof it === "string"
    ? { name: it, reqNew: false, reqRetrain: false, defaultExercises: [], checks: [] }
    : { name: it.name, reqNew: !!it.reqNew, reqRetrain: !!it.reqRetrain, defaultExercises: Array.isArray(it.defaultExercises) ? it.defaultExercises : [],
        checks: Array.isArray(it.checks) ? it.checks.map(c => ({ name: typeof c === "string" ? c : c.name })) : [] });
}
function names(arr) { return normalizeList(arr).map(it => it.name); }

// Completion % of required items for a student
function completionPct(student, exercises, routes) {
  const reqKey = (student.type === "retrain") ? "reqRetrain" : "reqNew";
  const reqEx = exercises.filter(it => it[reqKey]).map(it => it.name);
  const reqRt = routes.filter(it => it[reqKey]).map(it => it.name);
  const total = reqEx.length + reqRt.length;
  if (total === 0) return null;
  const doneEx = new Set(); const doneRt = new Set();
  student.lessons.forEach(l => {
    (l.exercises||[]).forEach(e => doneEx.add(e));
    (l.routes||[]).forEach(r => doneRt.add(r));
  });
  (student.otherRoutes||[]).forEach(r => doneRt.add(r));
  const done = reqEx.filter(e => doneEx.has(e)).length + reqRt.filter(r => doneRt.has(r)).length;
  return Math.round((done / total) * 100);
}

function lastLessonDate(student) {
  if (!student.lessons || student.lessons.length === 0) return null;
  return student.lessons.map(l => l.date).sort().slice(-1)[0];
}

function daysAgo(dateStr) {
  if (!dateStr) return null;
  const d = new Date(dateStr + "T12:00:00");
  const now = new Date(today() + "T12:00:00");
  return Math.round((now - d) / 86400000);
}

export default function App() {
  const [students, setStudents] = useState([]);
  const [schedule, setSchedule] = useState([]);
  const [phrases, setPhrases] = useState(DEFAULT_PHRASES);
  const [newPhrase, setNewPhrase] = useState("");
  const [editPhraseIdx, setEditPhraseIdx] = useState(null);
  const [showPhraseManager, setShowPhraseManager] = useState(false);
  const [phraseDragIdx, setPhraseDragIdx] = useState(null);
  const [phraseOverIdx, setPhraseOverIdx] = useState(null);
  const [editPhraseText, setEditPhraseText] = useState("");
  const [editPhraseMode, setEditPhraseMode] = useState("voice");
  const [editPhraseSound, setEditPhraseSound] = useState("horn");
  const [schedDate, setSchedDate] = useState("");
  const [schedTime, setSchedTime] = useState("");
  const [schedStudentId, setSchedStudentId] = useState("");
  const [schedDuration, setSchedDuration] = useState(90);
  const [schedNotes, setSchedNotes] = useState("");
  const [schedViewDate, setSchedViewDate] = useState(today());
  const [incomeMonth, setIncomeMonth] = useState(monthStrOf(today()));
  const [showSchedForm, setShowSchedForm] = useState(false);
  const [editSchedId, setEditSchedId] = useState(null);
  const [exercises, setExercises] = useState(DEFAULT_EXERCISES);
  const [routes, setRoutes] = useState(DEFAULT_ROUTES);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [view, setView] = useState("schedule");
  const [selectedStudent, setSelectedStudent] = useState(null);
  const [editLesson, setEditLesson] = useState(null);
  const [editStudentName, setEditStudentName] = useState("");
  const [editStudentPhone, setEditStudentPhone] = useState("");
  const [editStudentJob, setEditStudentJob] = useState("");
  const [editStudentNotes, setEditStudentNotes] = useState("");
  const [editStudentType, setEditStudentType] = useState("new");
  const [editStudentAutomatic, setEditStudentAutomatic] = useState(false);
  const [newStudentName, setNewStudentName] = useState("");
  const [newStudentType, setNewStudentType] = useState("new");
  const [duplicateWarning, setDuplicateWarning] = useState(false);
  const [newStudentPhone, setNewStudentPhone] = useState("");
  const [newStudentJob, setNewStudentJob] = useState("");
  const [newStudentNotes, setNewStudentNotes] = useState("");
  const [searchQuery, setSearchQuery] = useState("");
  const [showAddMenu, setShowAddMenu] = useState(false);
  const [showHeaderMenu, setShowHeaderMenu] = useState(false);
  const [showSmsImport, setShowSmsImport] = useState(false);
  const [smsText, setSmsText] = useState("");
  const [smsDate, setSmsDate] = useState("");
  const [smsOverrides, setSmsOverrides] = useState({});
  const [confirmDialog, setConfirmDialog] = useState(null);
  const [lessonDate, setLessonDate] = useState(today());
  const [lessonDuration, setLessonDuration] = useState(90);
  const [lessonExercises, setLessonExercises] = useState([]);
  const [lessonRoutes, setLessonRoutes] = useState([]);
  const [lessonNotes, setLessonNotes] = useState("");
  const [lessonIsSim, setLessonIsSim] = useState(false);
  const [lessonSimResults, setLessonSimResults] = useState({});
  const [convertingSchedId, setConvertingSchedId] = useState(null);
  const [convertReturnView, setConvertReturnView] = useState(null);
  const [showOtherRoutes, setShowOtherRoutes] = useState(false);
  const [showOtherCard, setShowOtherCard] = useState(false);
  const [showExamCard, setShowExamCard] = useState(false);
  const [showSecretaryCard, setShowSecretaryCard] = useState(false);
  const [showCompleteCard, setShowCompleteCard] = useState(false);
  const [openLessonTags, setOpenLessonTags] = useState({});
  const [qCats, setQCats] = useState([]);
  const [qSearch, setQSearch] = useState("");
  const [qShowCats, setQShowCats] = useState(false);
  const [qDeck, setQDeck] = useState([]);
  const [qCurrent, setQCurrent] = useState(null);
  const [qShow, setQShow] = useState(false);
  const [qAuto, setQAuto] = useState(false);
  const [questionsReturn, setQuestionsReturn] = useState(null);
  const [visits, setVisits] = useState(null);
  const [visitsError, setVisitsError] = useState(false);
  const [visitsReturn, setVisitsReturn] = useState(null);
  const [customSound, setCustomSound] = useState(null); // { name, data } or null
  const [soundMsg, setSoundMsg] = useState("");
  const [fuel, setFuel] = useState({});
  const [showFuelForm, setShowFuelForm] = useState(false);
  const [fuelPetrol, setFuelPetrol] = useState("");
  const [fuelLpg, setFuelLpg] = useState("");
  const [fuelMsg, setFuelMsg] = useState("");
  const [fuelDate, setFuelDate] = useState("");
  const [user, setUser] = useState(undefined); // undefined = checking, null = signed out
  const [authError, setAuthError] = useState("");
  const [accessDenied, setAccessDenied] = useState(false);
  const [newExercise, setNewExercise] = useState("");
  const [newRoute, setNewRoute] = useState("");
  const [managerPhone, setManagerPhone] = useState("");

  // Keep the screen on while the app is open (Screen Wake Lock API)
  useEffect(() => {
    let lock = null;
    let acquiring = false;
    async function acquire() {
      if (lock || acquiring) return;
      if (!("wakeLock" in navigator) || document.visibilityState !== "visible") return;
      acquiring = true;
      try {
        lock = await navigator.wakeLock.request("screen");
        lock.addEventListener("release", () => { lock = null; });
      } catch (e) { /* not allowed right now (e.g. battery saver) */ }
      acquiring = false;
    }
    function onVisible() { if (document.visibilityState === "visible") acquire(); }
    acquire();
    document.addEventListener("visibilitychange", onVisible);
    document.addEventListener("pointerdown", acquire);
    return () => {
      document.removeEventListener("visibilitychange", onVisible);
      document.removeEventListener("pointerdown", acquire);
      if (lock) lock.release().catch(() => {});
    };
  }, []);

  // Fuel paid by the instructor for the school car (petrol / LPG), per day
  useEffect(() => {
    if (!user) return;
    getDoc(FUEL_DOC)
      .then(snap => setFuel(snap.exists() ? (snap.data().days || {}) : {}))
      .catch(e => console.error(e));
  }, [user]);

  async function saveFuel(date, petrol, lpg) {
    const p = Math.max(0, Number(String(petrol).replace(",", ".")) || 0);
    const l = Math.max(0, Number(String(lpg).replace(",", ".")) || 0);
    const entry = (p > 0 || l > 0) ? { petrol: p, lpg: l } : null;
    try {
      await setDoc(FUEL_DOC, { days: { [date]: entry || deleteField() } }, { merge: true });
      setFuel(prev => { const n = { ...prev }; if (entry) n[date] = entry; else delete n[date]; return n; });
      setFuelMsg("");
      return true;
    } catch (e) {
      console.error(e);
      setFuelMsg("⚠ Δεν αποθηκεύτηκε (" + (e.code || e.message) + ").");
      return false;
    }
  }

  // Payment sound: the user's own uploaded file if set, otherwise the built-in cash register
  const soundAudioRef = useRef(null);
  function playPaymentSound() {
    const cs = latestRef.current.customSound;
    if (!cs || !cs.data) { beep("cash"); return; }
    try {
      if (soundAudioRef.current) { soundAudioRef.current.pause(); }
      const a = new Audio(cs.data);
      soundAudioRef.current = a;
      try {
        // route the uploaded file through the same loudness chain
        const ctx = new (window.AudioContext || window.webkitAudioContext)();
        ctx.createMediaElementSource(a).connect(loudChain(ctx, 1.4));
        setTimeout(() => { try { ctx.close(); } catch (err) {} }, 16000);
      } catch (err) { /* plays at normal loudness */ }
      a.play().catch(() => beep("cash"));
      setTimeout(() => { try { a.pause(); } catch (e) {} }, 15000); // never longer than 15s
    } catch (e) { beep("cash"); }
  }

  useEffect(() => {
    if (!user) return;
    getDoc(SOUND_DOC)
      .then(snap => setCustomSound(snap.exists() && snap.data().data ? { name: snap.data().name || "Δικός μου ήχος", data: snap.data().data } : null))
      .catch(e => console.error(e));
  }, [user]);

  function onSoundFile(ev) {
    const file = ev.target.files && ev.target.files[0];
    ev.target.value = "";
    if (!file) return;
    if (file.size > MAX_SOUND_BYTES) {
      setSoundMsg(`⚠ Το αρχείο είναι ${Math.round(file.size / 1024)} KB. Το όριο είναι ${Math.round(MAX_SOUND_BYTES / 1024)} KB — διάλεξε πιο σύντομο ήχο (λίγα δευτερόλεπτα, mp3).`);
      return;
    }
    setSoundMsg("Ανέβασμα…");
    const reader = new FileReader();
    reader.onload = async () => {
      const data = reader.result;
      const test = new Audio(data);
      test.oncanplaythrough = null;
      test.onerror = () => setSoundMsg("⚠ Ο browser δεν μπορεί να παίξει αυτό το αρχείο. Δοκίμασε mp3.");
      try {
        await setDoc(SOUND_DOC, { name: file.name, data });
        setCustomSound({ name: file.name, data });
        setSoundMsg("✓ Αποθηκεύτηκε. Πάτα «Δοκιμή ήχου» για να τον ακούσεις.");
      } catch (e) {
        console.error(e);
        setSoundMsg("⚠ Δεν αποθηκεύτηκε (" + (e.code || e.message) + ").");
      }
    };
    reader.onerror = () => setSoundMsg("⚠ Δεν ήταν δυνατή η ανάγνωση του αρχείου.");
    reader.readAsDataURL(file);
  }

  async function resetSound() {
    try {
      await setDoc(SOUND_DOC, { name: deleteField(), data: deleteField() }, { merge: true });
      setCustomSound(null);
      setSoundMsg("✓ Επανήλθε ο ήχος ταμειακής.");
    } catch (e) { console.error(e); setSoundMsg("⚠ Δεν ήταν δυνατή η επαναφορά."); }
  }

  // Payment reminder: cash-register sound when a lesson with an unpaid € amount ends.
  // "Αργότερα" snoozes it for SNOOZE_MIN (5) minutes; it keeps coming back (same day) until marked paid.
  useEffect(() => {
    const SNOOZE_MIN = 5;
    function check() {
      if (latestRef.current.dialogOpen) return; // don't cover another open dialog; try next tick
      let fired = {}, snooze = {};
      try { fired = JSON.parse(localStorage.getItem("payReminderFired") || "{}"); } catch (e) {}
      try { snooze = JSON.parse(localStorage.getItem("payReminderSnooze") || "{}"); } catch (e) {}
      const todayStr = today();
      const now = new Date();
      const nowMs = now.getTime();
      const nowMin = now.getHours() * 60 + now.getMinutes();
      const list = (latestRef.current.schedule || []).filter(e => e.date === todayStr && !e.paid && hasMoney(e.notes) && e.time && (e.duration != null ? e.duration : 90) > 0);
      // snoozed reminders whose time has come
      let e = list.find(x => snooze[x.id] && nowMs >= snooze[x.id]);
      // otherwise any lesson of today that has ended and hasn't rung yet (even hours later, e.g. app was in the background)
      if (!e) e = list.find(x => {
        if (fired[x.id] || snooze[x.id]) return false;
        const [h, m] = x.time.split(":").map(Number);
        const end = h * 60 + m + (x.duration != null ? x.duration : 90);
        return nowMin >= end;
      });
      // tidy old entries (other days / already paid)
      const ids = new Set(list.map(x => String(x.id)));
      Object.keys(fired).forEach(k => { if (fired[k] !== todayStr) delete fired[k]; });
      Object.keys(snooze).forEach(k => { if (!ids.has(k)) delete snooze[k]; });
      if (e) { fired[e.id] = todayStr; delete snooze[e.id]; }
      try { localStorage.setItem("payReminderFired", JSON.stringify(fired)); localStorage.setItem("payReminderSnooze", JSON.stringify(snooze)); } catch (err) {}
      if (!e) return;
      playPaymentSound();
      try { if (navigator.vibrate) navigator.vibrate([200, 100, 200]); } catch (err) {}
      const id = e.id;
      setConfirmDialog({
        icon: "💰",
        message: `Τέλος μαθήματος ${e.time}–${addMinutesToTime(e.time, e.duration != null ? e.duration : 90)}: ${e.studentName} — πληρωμή ${formatEuro(sumMoney(e.notes))}`,
        confirmLabel: "✓ Πληρώθηκε",
        cancelLabel: `Αργότερα (σε ${SNOOZE_MIN}')`,
        onConfirm: () => {
          const { schedule: cur, updateSchedule: upd } = latestRef.current;
          upd(cur.map(x => x.id === id ? { ...x, paid: true } : x));
        },
        onCancel: () => {
          let sn = {};
          try { sn = JSON.parse(localStorage.getItem("payReminderSnooze") || "{}"); } catch (err) {}
          sn[id] = Date.now() + SNOOZE_MIN * 60000;
          try { localStorage.setItem("payReminderSnooze", JSON.stringify(sn)); } catch (err) {}
        }
      });
    }
    check();
    const t = setInterval(check, 20000);
    return () => clearInterval(t);
  }, []);

  useEffect(() => onAuthStateChanged(auth, u => setUser(u || null)), []);

  useEffect(() => {
    if (!user) return;
    setAccessDenied(false);
    async function load() {
      try {
        const snap = await getDoc(DATA_DOC);
        if (snap.exists()) {
          const data = snap.data();
          setStudents(data.students || []);
          if (data.exercises) setExercises(normalizeList(data.exercises));
          if (data.routes) setRoutes(normalizeList(data.routes));
          if (data.schedule) setSchedule(data.schedule);
          if (data.phrases) setPhrases(normalizePhrases(data.phrases));
          if (data.managerPhone) setManagerPhone(data.managerPhone);
        }
      } catch(e) { console.error(e); if (e && e.code === "permission-denied") setAccessDenied(true); }
      setLoading(false);
    }
    load();
  }, [user]);

  useEffect(() => {
    if (!user) return;
    async function logVisit() {
      try {
        const id = getDeviceId();
        const snap = await getDoc(VISITS_DOC);
        const devices = snap.exists() ? (snap.data().devices || {}) : {};
        const prev = devices[id] || {};
        const now = Date.now();
        const entry = {
          first: prev.first || now,
          last: now,
          count: (prev.count || 0) + 1,
          ua: describeDevice(),
          scr: window.screen.width + "×" + window.screen.height,
          tz: (Intl.DateTimeFormat().resolvedOptions().timeZone) || "",
          lang: navigator.language || "",
          em: (user && user.email) || "",
        };
        await setDoc(VISITS_DOC, { devices: { [id]: entry } }, { merge: true });
        setVisits({ ...devices, [id]: { ...prev, ...entry } });
      } catch (e) { console.error(e); }
    }
    logVisit();
  }, [user]);

  async function signInGoogle() {
    setAuthError("");
    try {
      await signInWithPopup(auth, new GoogleAuthProvider());
    } catch (e) {
      console.error(e);
      const code_ = e && e.code;
      setAuthError(
        code_ === "auth/popup-closed-by-user" || code_ === "auth/cancelled-popup-request" ? "Η σύνδεση ακυρώθηκε." :
        code_ === "auth/popup-blocked" ? "Ο browser μπλόκαρε το παράθυρο σύνδεσης. Επίτρεψε τα αναδυόμενα παράθυρα και ξαναδοκίμασε." :
        code_ === "auth/unauthorized-domain" ? "Ο τομέας της εφαρμογής δεν είναι εγκεκριμένος στο Firebase (Authentication → Settings → Authorized domains)." :
        code_ === "auth/operation-not-allowed" ? "Η σύνδεση με Google δεν έχει ενεργοποιηθεί στο Firebase (Authentication → Sign-in method)." :
        "Αποτυχία σύνδεσης: " + (code_ || (e && e.message) || "άγνωστο σφάλμα")
      );
    }
  }
  async function doSignOut() {
    try { await signOut(auth); } catch (e) { console.error(e); }
    setStudents([]); setSchedule([]); setSelectedStudent(null);
    setVisits(null); setLoading(true); setView("schedule");
  }

  async function loadVisits() {
    try {
      const snap = await getDoc(VISITS_DOC);
      setVisits(snap.exists() ? (snap.data().devices || {}) : {});
      setVisitsError(false);
    } catch (e) { console.error(e); setVisitsError(true); }
  }
  async function setDeviceMine(id, mine) {
    try {
      await setDoc(VISITS_DOC, { devices: { [id]: { mine } } }, { merge: true });
      setVisits(prev => ({ ...(prev || {}), [id]: { ...((prev || {})[id] || {}), mine } }));
    } catch (e) { console.error(e); setVisitsError(true); }
  }
  async function deleteDevice(id) {
    try {
      await setDoc(VISITS_DOC, { devices: { [id]: deleteField() } }, { merge: true });
      setVisits(prev => { const n = { ...(prev || {}) }; delete n[id]; return n; });
    } catch (e) { console.error(e); setVisitsError(true); }
  }

  async function persist(s, ex, rt, sch, phr, mgrPhone) {
    setSaving(true);
    try { await setDoc(DATA_DOC, { students: s, exercises: ex, routes: rt, schedule: sch !== undefined ? sch : schedule, phrases: phr !== undefined ? phr : phrases, managerPhone: mgrPhone !== undefined ? mgrPhone : managerPhone }); }
    catch(e) { console.error(e); }
    setSaving(false);
  }

  function updateStudents(updater) {
    setStudents(prev => {
      const next = typeof updater === "function" ? updater(prev) : updater;
      persist(next, exercises, routes);
      return next;
    });
  }
  function updateExercises(newEx) { setExercises(newEx); persist(students, newEx, routes); }
  function updateRoutes(newRt) { setRoutes(newRt); persist(students, exercises, newRt); }
  function updateSchedule(newSch) { setSchedule(newSch); persist(students, exercises, routes, newSch); }
  const latestRef = useRef({});
  latestRef.current = { schedule, updateSchedule, customSound, dialogOpen: !!confirmDialog };
  function updatePhrases(newPhr) { setPhrases(newPhr); persist(students, exercises, routes, undefined, newPhr); }
  function updateManagerPhone(newPhone) { setManagerPhone(newPhone); persist(students, exercises, routes, undefined, undefined, newPhone); }

  function speak(text) {
    try {
      window.speechSynthesis.cancel();
      const u = new SpeechSynthesisUtterance(text);
      u.lang = "el-GR";
      u.rate = 1.0;
      window.speechSynthesis.speak(u);
    } catch (e) { console.error(e); }
  }

  function playTone(ctx, freq, start, dur, type = "sine", vol = 0.4) {
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.connect(gain); gain.connect(ctx.destination);
    osc.frequency.value = freq;
    osc.type = type;
    gain.gain.setValueAtTime(vol, ctx.currentTime + start);
    gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + start + dur);
    osc.start(ctx.currentTime + start);
    osc.stop(ctx.currentTime + start + dur);
  }

  function playSiren(ctx, start, dur, fLow, fHigh, vol) {
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.connect(gain); gain.connect(ctx.destination);
    osc.type = "square";
    osc.frequency.setValueAtTime(fLow, ctx.currentTime + start);
    osc.frequency.linearRampToValueAtTime(fHigh, ctx.currentTime + start + dur/2);
    osc.frequency.linearRampToValueAtTime(fLow, ctx.currentTime + start + dur);
    gain.gain.setValueAtTime(vol, ctx.currentTime + start);
    gain.gain.setValueAtTime(vol, ctx.currentTime + start + dur - 0.05);
    gain.gain.linearRampToValueAtTime(0.001, ctx.currentTime + start + dur);
    osc.start(ctx.currentTime + start);
    osc.stop(ctx.currentTime + start + dur);
  }

  const SOUND_DUR = { horn: 800, hornDouble: 1300, siren: 1200, alarm: 1100, buzzer: 700, beeps: 900 };

  // Makes a sound as loud as possible without distortion: boost, compress, then limit just below clipping
  function loudChain(ctx, boost) {
    const g = ctx.createGain(); g.gain.value = boost;
    const comp = ctx.createDynamicsCompressor();
    comp.threshold.value = -28; comp.knee.value = 6; comp.ratio.value = 12; comp.attack.value = 0.002; comp.release.value = 0.2;
    const makeup = ctx.createGain(); makeup.gain.value = 2.2;
    const limit = ctx.createDynamicsCompressor();
    limit.threshold.value = -1.5; limit.knee.value = 0; limit.ratio.value = 20; limit.attack.value = 0.001; limit.release.value = 0.1;
    g.connect(comp); comp.connect(makeup); makeup.connect(limit); limit.connect(ctx.destination);
    return g;
  }

  function beep(typeOverride) {
    const t = typeOverride || "horn";
    try {
      const ctx = new (window.AudioContext || window.webkitAudioContext)();
      switch (t) {
        case "horn":
          playTone(ctx, 300, 0, 0.7, "sawtooth", 0.9); playTone(ctx, 375, 0, 0.7, "sawtooth", 0.7); break;
        case "hornDouble":
          playTone(ctx, 300, 0, 0.45, "sawtooth", 0.9); playTone(ctx, 375, 0, 0.45, "sawtooth", 0.7);
          playTone(ctx, 300, 0.6, 0.55, "sawtooth", 0.9); playTone(ctx, 375, 0.6, 0.55, "sawtooth", 0.7); break;
        case "siren":
          playSiren(ctx, 0, 1.1, 600, 1200, 0.85); break;
        case "alarm":
          playTone(ctx, 900, 0, 0.22, "square", 0.85); playTone(ctx, 650, 0.25, 0.22, "square", 0.85);
          playTone(ctx, 900, 0.5, 0.22, "square", 0.85); playTone(ctx, 650, 0.75, 0.22, "square", 0.85); break;
        case "buzzer":
          playTone(ctx, 160, 0, 0.65, "square", 0.95); break;
        case "beeps":
          playTone(ctx, 1100, 0, 0.18, "square", 0.9); playTone(ctx, 1100, 0.28, 0.18, "square", 0.9); playTone(ctx, 1100, 0.56, 0.25, "square", 0.9); break;
        case "cash": {
          // Old mechanical cash register: key clatter, 4 metallic bell strikes, drawer sliding open
          const master = ctx.createGain();
          master.gain.value = 1;
          master.connect(loudChain(ctx, 1.6));
          const now = ctx.currentTime;
          const tn = (freq, start, dur, type, vol) => {
            const o = ctx.createOscillator(); const g = ctx.createGain();
            o.type = type; o.frequency.value = freq; o.connect(g); g.connect(master);
            g.gain.setValueAtTime(vol, now + start);
            g.gain.exponentialRampToValueAtTime(0.001, now + start + dur);
            o.start(now + start); o.stop(now + start + dur);
          };
          const nz = (start, dur, vol, power) => {
            const len = Math.max(1, Math.floor(ctx.sampleRate * dur));
            const b = ctx.createBuffer(1, len, ctx.sampleRate);
            const d = b.getChannelData(0);
            for (let i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * vol * Math.pow(1 - i / len, power);
            const src = ctx.createBufferSource(); src.buffer = b; src.connect(master); src.start(now + start);
          };
          [0, 0.06, 0.13, 0.19, 0.24].forEach(t => { nz(t, 0.035, 0.55, 2); tn(110, t, 0.05, "square", 0.25); });
          const BELL = 2200;
          const PARTIALS = [[1.0, 0.45, 1.0], [1.004, 0.30, 1.0], [2.76, 0.22, 0.55], [5.40, 0.13, 0.30], [8.93, 0.07, 0.15]];
          [[0.32, 0.8, 1.0], [0.52, 0.75, 1.0], [0.72, 0.8, 1.0], [0.92, 1.0, 1.9]].forEach(([t, loud, lf]) => {
            nz(t, 0.012, 0.35 * loud, 1);
            PARTIALS.forEach(([ratio, vol, dur]) => tn(BELL * ratio, t, dur * lf, "sine", vol * loud));
          });
          nz(1.05, 0.40, 0.22, 1.5);
          tn(90, 1.42, 0.12, "square", 0.35);
          nz(1.42, 0.05, 0.5, 2);
          break;
        }
        default:
          playTone(ctx, 300, 0, 0.7, "sawtooth", 0.9);
      }
    } catch (e) { console.error(e); }
  }

  function playFeedback(p) {
    const mode = p.mode || "voice";
    const sound = p.sound || "horn";
    if (mode === "beep") { beep(sound); return; }
    if (mode === "voice") { speak(p.text); return; }
    beep(sound);
    setTimeout(() => speak(p.text), (SOUND_DUR[sound] || 800) + 150);
  }

  function addScheduleEntry() {
    if (!schedDate || !schedTime || !schedStudentId) return;
    const stu = students.find(x => String(x.id) === String(schedStudentId));
    if (editSchedId) {
      updateSchedule(schedule.map(e => e.id === editSchedId
        ? { ...e, date: schedDate, time: schedTime, studentId: schedStudentId, studentName: stu ? stu.name : e.studentName, duration: schedDuration === "" ? 90 : schedDuration, notes: schedNotes }
        : e));
    } else {
      const entry = {
        id: Date.now(),
        date: schedDate,
        time: schedTime,
        studentId: schedStudentId,
        studentName: stu ? stu.name : "—",
        duration: schedDuration === "" ? 90 : schedDuration,
        notes: schedNotes,
      };
      updateSchedule([...schedule, entry]);
    }
    setSchedViewDate(schedDate);
    setSchedDate(""); setSchedTime(""); setSchedStudentId(""); setSchedDuration(90); setSchedNotes("");
    setShowSchedForm(false); setEditSchedId(null);
  }

  function startEditSchedule(e) {
    setSchedDate(e.date); setSchedTime(e.time); setSchedStudentId(e.studentId);
    setSchedDuration(e.duration || 90); setSchedNotes(e.notes || "");
    setEditSchedId(e.id); setShowSchedForm(true);
    setTimeout(() => {
      const el = document.getElementById('sched-form');
      if (el) el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }, 100);
  }

  function closeSchedForm() {
    setShowSchedForm(false); setEditSchedId(null);
    setSchedDate(""); setSchedTime(""); setSchedStudentId(""); setSchedDuration(90); setSchedNotes("");
  }

  function deleteScheduleEntry(id) {
    setConfirmDialog({ message: "Να διαγραφεί αυτό το ραντεβού από το πρόγραμμα;",
      onConfirm: () => updateSchedule(schedule.filter(e => e.id !== id)) });
  }

  function openStudentFromSchedule(studentId) {
    const stu = students.find(x => String(x.id) === String(studentId));
    if (stu) { setSelectedStudent(stu); setView("student"); }
    else alert("Ο μαθητής έχει διαγραφεί. Το ραντεβού παραμένει στο ιστορικό.");
  }

  function openScheduleDate(date) {
    setSchedViewDate(date);
    setView("schedule");
  }

  function startAddStudent(type) {
    setNewStudentType(type);
    setNewStudentName(""); setNewStudentPhone(""); setNewStudentJob(""); setNewStudentNotes("");
    setDuplicateWarning(false);
    setView("addStudent");
  }

  function addStudent() {
    if (!newStudentName.trim()) return;
    const exists = students.some(st => st.name.toLowerCase() === newStudentName.trim().toLowerCase());
    if (exists) { setDuplicateWarning(true); return; }
    const st = { id: Date.now(), name: newStudentName.trim(), phone: newStudentPhone.trim(), job: newStudentJob.trim(), notes: newStudentNotes.trim(), type: newStudentType, lessons: [] };
    updateStudents(prev => [...prev, st]);
    setNewStudentName(""); setNewStudentPhone(""); setNewStudentJob(""); setNewStudentNotes("");
    setView("home");
  }

  function startEditStudent(s) {
    setEditStudentName(s.name); setEditStudentPhone(s.phone||"");
    setEditStudentJob(s.job||""); setEditStudentNotes(s.notes||"");
    setEditStudentType(s.type || "new");
    setEditStudentAutomatic(!!s.automatic);
    setView("editStudent");
  }

  function saveStudent() {
    updateStudents(prev => prev.map(s => {
      if (s.id !== selectedStudent.id) return s;
      const updated = { ...s, name: editStudentName.trim(), phone: editStudentPhone.trim(), job: editStudentJob.trim(), notes: editStudentNotes.trim(), type: editStudentType, automatic: editStudentAutomatic };
      setSelectedStudent(updated); return updated;
    }));
    setView("student");
  }

  function deleteStudent(id) {
    setConfirmDialog({ message: "Να διαγραφεί οριστικά ο μαθητής με όλα τα μαθήματά του;",
      onConfirm: () => { updateStudents(prev => prev.filter(s => s.id !== id)); setView("home"); }
    });
  }

  function openStudent(s) { setSelectedStudent(s); setView("student"); }

  function scrollToRoutesSection() {
    setTimeout(() => {
      const el = document.getElementById('lesson-routes-section');
      if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }, 100);
  }

  function startAddLesson() {
    setLessonDate(today()); setLessonDuration(90); setLessonExercises([]);
    setLessonRoutes([]); setLessonNotes(""); setEditLesson(null); setView("addLesson");
    setLessonIsSim(false); setLessonSimResults({});
    scrollToRoutesSection();
  }

  function convertScheduleToLesson(entry, returnView) {
    const stu = students.find(x => String(x.id) === String(entry.studentId));
    if (!stu) { alert("Ο μαθητής έχει διαγραφεί."); return; }
    setSelectedStudent(stu);
    setLessonDate(entry.date); setLessonDuration(entry.duration != null ? entry.duration : 90); setLessonExercises([]);
    setLessonRoutes([]); setLessonNotes(""); setEditLesson(null);
    setLessonIsSim(false); setLessonSimResults({});
    setConvertingSchedId(entry.id);
    setConvertReturnView(typeof returnView === "string" ? returnView : null);
    setView("addLesson");
    scrollToRoutesSection();
  }

  function startEditLesson(lesson) {
    setLessonDate(lesson.date); setLessonDuration(lesson.duration);
    setLessonExercises(lesson.exercises); setLessonRoutes(lesson.routes);
    setLessonNotes(lesson.notes); setEditLesson(lesson.id); setView("addLesson");
    setLessonIsSim(!!lesson.simulation); setLessonSimResults(lesson.simulation ? lesson.simulation.results : {});
    scrollToRoutesSection();
  }

  function saveLesson() {
    const lesson = { id: editLesson||Date.now(), date: lessonDate, duration: lessonDuration === "" ? 90 : lessonDuration, exercises: lessonExercises, routes: lessonRoutes, notes: lessonNotes };
    if (lessonIsSim) lesson.simulation = { results: lessonSimResults, summary: computeSim(exercises, lessonSimResults) };
    const nextStudents = students.map(s => {
      if (s.id !== selectedStudent.id) return s;
      const lessons = editLesson ? s.lessons.map(l => l.id===editLesson ? lesson : l) : [...s.lessons, lesson];
      return { ...s, lessons };
    });
    setStudents(nextStudents);
    setSelectedStudent(nextStudents.find(s => s.id === selectedStudent.id));
    let backTo = "student";
    if (convertingSchedId) {
      const nextSched = schedule.map(e => e.id === convertingSchedId ? { ...e, converted: true } : e);
      setSchedule(nextSched);
      persist(nextStudents, exercises, routes, nextSched);
      setConvertingSchedId(null);
      if (convertReturnView) backTo = convertReturnView;
      setConvertReturnView(null);
    } else {
      persist(nextStudents, exercises, routes);
    }
    setView(backTo);
  }

  function deleteLesson(lid) {
    setConfirmDialog({ message: "Να διαγραφεί οριστικά αυτό το μάθημα;",
      onConfirm: () => { updateStudents(prev => prev.map(s => {
        if (s.id !== selectedStudent.id) return s;
        const lessons = s.lessons.filter(l => l.id !== lid);
        const updated = { ...s, lessons }; setSelectedStudent(updated); return updated;
      })); }
    });
  }

  function toggleArr(arr, setArr, val) {
    setArr(prev => prev.includes(val) ? prev.filter(v => v !== val) : [...prev, val]);
  }

  const StatusBadge = () => saving ? <div style={s.savingBadge}>💾 Αποθήκευση...</div> : null;

  if (user === undefined) return (
    <div style={{...s.page, display:"flex", alignItems:"center", justifyContent:"center", minHeight:"100vh"}}>
      <div style={{textAlign:"center", color:"#888"}}>
        <div style={{fontSize:40}}>🚗</div>
        <div style={{marginTop:12, fontSize:15}}>Φόρτωση...</div>
      </div>
    </div>
  );

  if (!user) return (
    <div style={{...s.page, display:"flex", alignItems:"center", justifyContent:"center", minHeight:"100vh"}}>
      <div style={{textAlign:"center", maxWidth:300, width:"90%"}}>
        <div style={{fontSize:56}}>🚗</div>
        <div style={{fontSize:20, fontWeight:800, color:"#1a237e", marginTop:10}}>Οδηγώ & Μαθαίνω</div>
        <div style={{fontSize:13, color:"#888", margin:"6px 0 20px"}}>Συνδέσου για να συνεχίσεις</div>
        <button style={{...s.btnPrimary, width:"100%", marginTop:0, padding:"14px"}} onClick={signInGoogle}>🔐 Σύνδεση με Google</button>
        {authError && <div style={{color:"#c62828", fontSize:13, fontWeight:600, marginTop:12, lineHeight:1.4}}>{authError}</div>}
      </div>
    </div>
  );

  if (accessDenied) return (
    <div style={{...s.page, display:"flex", alignItems:"center", justifyContent:"center", minHeight:"100vh"}}>
      <div style={{textAlign:"center", maxWidth:300, width:"90%"}}>
        <div style={{fontSize:48}}>⛔</div>
        <div style={{fontSize:18, fontWeight:800, color:"#c62828", marginTop:10}}>Δεν έχεις πρόσβαση</div>
        <div style={{fontSize:13, color:"#666", margin:"8px 0 20px", lineHeight:1.5}}>Ο λογαριασμός {user.email} δεν έχει δικαίωμα να δει τα δεδομένα αυτής της εφαρμογής.</div>
        <button style={{...s.btnPrimary, width:"100%", marginTop:0, padding:"14px"}} onClick={doSignOut}>Αποσύνδεση</button>
      </div>
    </div>
  );

  if (loading) return (
    <div style={{...s.page, display:"flex", alignItems:"center", justifyContent:"center", minHeight:"100vh"}}>
      <div style={{textAlign:"center", color:"#888"}}>
        <div style={{fontSize:40}}>🚗</div>
        <div style={{marginTop:12, fontSize:15}}>Φόρτωση δεδομένων...</div>
      </div>
    </div>
  );

  if (confirmDialog) return (
    <div style={s.page}>
      <div style={s.overlay}>
        <div style={s.dialog}>
          <div style={s.dialogIcon}>{confirmDialog.icon || "⚠️"}</div>
          <div style={s.dialogMsg}>{confirmDialog.message}</div>
          <div style={s.dialogBtns}>
            <button style={s.dialogCancel} onClick={() => { if (confirmDialog.onCancel) confirmDialog.onCancel(); setConfirmDialog(null); }}>
              {confirmDialog.cancelLabel || "Ακύρωση"}
            </button>
            <button style={s.dialogConfirm} onClick={() => { confirmDialog.onConfirm(); setConfirmDialog(null); }}>
              {confirmDialog.confirmLabel || "Διαγραφή"}
            </button>
          </div>
        </div>
      </div>
    </div>
  );

  if (view === "home") return (
    <div style={s.page}>
      <div style={s.header}>
        <div style={{maxWidth:600, margin:"0 auto", display:"flex", alignItems:"center", gap:14}}>
          <span style={s.logo}>🚗</span>
          <div style={{flex:1}}><div style={s.appTitle}>Οδηγώ & Μαθαίνω</div><div style={s.appSub}>Διαχείριση Μαθητών</div></div>
          <StatusBadge />
          <div style={{position:"relative", flexShrink:0}}>
            <button style={s.settingsBtn} onClick={() => setShowHeaderMenu(v => !v)}>⋮</button>
            {showHeaderMenu && (
              <div style={s.headerMenu}>
                <button style={s.headerMenuItem} onClick={() => { setShowHeaderMenu(false); setView("schedule"); }}>📅 Πρόγραμμα</button>
                <button style={s.headerMenuItem} onClick={() => { setShowHeaderMenu(false); setView("sounds"); }}>🔊 Φωνητικές Οδηγίες</button>
                <button style={s.headerMenuItem} onClick={() => { setShowHeaderMenu(false); setQuestionsReturn(view); setView("questions"); }}>❓ Ερωτήσεις εξέτασης</button>
                <button style={s.headerMenuItem} onClick={() => { setShowHeaderMenu(false); setView("settings"); }}>⚙️ Ρυθμίσεις</button>
                <button style={s.headerMenuItem} onClick={() => { setShowHeaderMenu(false); setVisitsReturn(view); setView("visits"); loadVisits(); }}>🕵️ Επισκέψεις</button>
                <button style={s.headerMenuItem} onClick={() => { setShowHeaderMenu(false); setConfirmDialog({ message: "Να γίνει αποσύνδεση;", confirmLabel: "Αποσύνδεση", cancelLabel: "Άκυρο", onConfirm: doSignOut }); }}>🚪 Αποσύνδεση</button>
              </div>
            )}
          </div>
        </div>
      </div>
      <div style={s.container}>
        <div style={{position:"relative"}}>
          <div style={s.searchBox}>
            <span style={s.searchIcon}>🔍</span>
            <input style={{...s.searchInput, paddingRight: searchQuery ? 28 : 0}} placeholder="Αναζήτηση μαθητή..." value={searchQuery} onChange={e => setSearchQuery(e.target.value)}/>
            {searchQuery && <button style={s.searchClearInline} onClick={() => setSearchQuery("")}>✕</button>}
            <button style={s.searchAddBtn} onClick={() => setShowAddMenu(v => !v)}>{showAddMenu ? "✕" : "＋"}</button>
          </div>
          {showAddMenu && (
            <div style={s.addMenu}>
              <button style={s.addMenuItem} onClick={() => { setShowAddMenu(false); startAddStudent("new"); }}>+ Νέος Μαθητής</button>
              <button style={s.addMenuItem} onClick={() => { setShowAddMenu(false); startAddStudent("retrain"); }}>+ Μετεκπαίδευση</button>
            </div>
          )}
        </div>
        {!searchQuery && (() => {
          const nowStr = today() + "T" + new Date().toTimeString().slice(0,5);
          const upcoming = schedule
            .filter(e => (e.date + "T" + (e.time||"00:00")) >= nowStr)
            .sort((a,b) => (a.date+"T"+(a.time||"00:00")).localeCompare(b.date+"T"+(b.time||"00:00")));
          const next = upcoming[0];
          if (!next) return null;
          const exists = students.some(x => String(x.id) === String(next.studentId));
          const isToday = next.date === today();
          return (
            <div style={s.nextCard} onClick={() => exists && openStudentFromSchedule(next.studentId)}>
              <div style={s.nextLabel}>⏭️ Επόμενο μάθημα</div>
              <div style={s.nextMain}>{next.studentName} {(() => { const ns = students.find(x => String(x.id) === String(next.studentId)); return ns && ns.examDate ? <ExamBadge date={ns.examDate}/> : null; })()}</div>
              <div style={s.nextWhen}>{isToday ? "Σήμερα" : formatDate(next.date)} • 🕐 {next.time}</div>
            </div>
          );
        })()}
        {students.length === 0 && <div style={s.empty}><div style={{fontSize:48}}>🛣️</div><div style={s.emptyTitle}>Δεν έχεις μαθητές ακόμα</div><div style={s.emptyText}>Πάτησε το ＋ στην μπάρα αναζήτησης για να προσθέσεις μαθητή</div></div>}
        {(() => {
          const foldText = (t) => (t || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
          const q = foldText(searchQuery);
          const filtered = students.filter(st =>
            foldText(st.name).includes(q) ||
            foldText(st.phone).includes(q) ||
            foldText(st.job).includes(q) ||
            foldText(st.notes).includes(q)
          );
          const active = filtered.filter(st => !st.completed).sort((a,b) => a.name.localeCompare(b.name, 'el'));
          const completed = filtered.filter(st => st.completed).sort((a,b) => a.name.localeCompare(b.name, 'el'));
          const StudentRow = (st) => (
            <div key={st.id} style={s.studentCard} onClick={() => openStudent(st)}>
              <div style={s.studentAvatar}>{st.name.charAt(0).toUpperCase()}</div>
              <div style={s.studentInfo}>
                <div style={s.studentName}>{st.name} {st.type === "retrain" && <span style={s.typeBadge}>🔄 Μετεκπαίδευση</span>} {st.automatic && <span style={s.autoBadge}>⚙️ Αυτόματο</span>} {st.completed && <span style={s.completedBadge}>✅ Ολοκληρωμένος</span>} {st.examDate && <ExamBadge date={st.examDate}/>}</div>
                {st.phone && <div style={s.studentPhone}>{st.phone}</div>}
                <div style={s.studentMeta}>
                  {st.lessons.length} μαθήματα
                  {(() => { const d = daysAgo(lastLessonDate(st)); return d !== null ? <span style={{color:"#aaa"}}> • {d === 0 ? "σήμερα" : d === 1 ? "χθες" : `πριν ${d} μέρες`}</span> : null; })()}
                </div>
              </div>
              <span style={s.chevron}>›</span>
            </div>
          );
          return (
            <>
              {searchQuery && filtered.length === 0 && (
                <div style={s.empty}>
                  <div style={{fontSize:36}}>🔍</div>
                  <div style={s.emptyText}>Δεν βρέθηκε μαθητής</div>
                  <div style={{display:"flex", gap:8, marginTop:14, justifyContent:"center"}}>
                    <button style={{...s.addMenuItem, width:"auto", padding:"10px 16px"}} onClick={() => startAddStudent("new")}>+ Νέος Μαθητής</button>
                    <button style={{...s.addMenuItem, width:"auto", padding:"10px 16px"}} onClick={() => startAddStudent("retrain")}>+ Μετεκπαίδευση</button>
                  </div>
                </div>
              )}
              {active.map(StudentRow)}
              {completed.length > 0 && (
                <>
                  <div style={s.sectionDivider}>✅ Ολοκληρωμένοι Μαθητές ({completed.length})</div>
                  {completed.map(StudentRow)}
                </>
              )}
            </>
          );
        })()}
        {students.length > 0 && (
          <div style={s.totalBox}>
            <span style={s.totalLbl}>Σύνολο μαθητών</span>
            <span style={s.totalNum}>{students.length}</span>
          </div>
        )}
      </div>
    </div>
  );

  if (view === "addStudent") return (
    <div style={s.page}>
      <div style={s.header}><div style={s.headerInner}><button style={s.back} onClick={() => setView("home")}>‹ Πίσω</button><div style={s.appTitle}>{newStudentType === "retrain" ? "Νέα Μετεκπαίδευση" : "Νέος Μαθητής"}</div></div></div>
      <div style={s.container}><div style={s.formCard}>
        <label style={s.label}>Ονοματεπώνυμο</label>
        <input style={{...s.input, borderColor: duplicateWarning ? "#c62828" : "#e0e0e0"}} placeholder="π.χ. Γιώργος Παπαδόπουλος" value={newStudentName} onChange={e => { setNewStudentName(e.target.value); setDuplicateWarning(false); }}/>
        {duplicateWarning && <div style={{color:"#c62828", fontSize:13, fontWeight:600}}>⚠️ Υπάρχει ήδη μαθητής με αυτό το όνομα. Διαφοροποίησέ το λίγο (π.χ. προσθέσε αρχικό επωνύμου).</div>}
        <label style={s.label}>Τηλέφωνο (προαιρετικό)</label>
        <input style={s.input} placeholder="π.χ. 6901234567" value={newStudentPhone} onChange={e => setNewStudentPhone(e.target.value)}/>
        <label style={s.label}>Επάγγελμα (προαιρετικό)</label>
        <input style={s.input} placeholder="π.χ. Φοιτητής, Δάσκαλος..." value={newStudentJob} onChange={e => setNewStudentJob(e.target.value)}/>
        <label style={s.label}>Σημειώσεις (προαιρετικό)</label>
        <textarea style={{...s.input, height:70, resize:"vertical"}} placeholder="π.χ. Αγχώδης..." value={newStudentNotes} onChange={e => setNewStudentNotes(e.target.value)}/>
        <button style={s.btnPrimary} onClick={addStudent}>Αποθήκευση</button>
      </div></div>
    </div>
  );

  if (view === "student" && selectedStudent) {
    const st = selectedStudent;
    const sorted = [...st.lessons].sort((a,b) => b.date.localeCompare(a.date));
    const pendingAppts = schedule
      .filter(e => String(e.studentId) === String(st.id) && !e.converted && !e.skipped
        && (e.duration != null ? e.duration : 90) > 0 && e.date <= today())
      .sort((a, b) => (b.date + (b.time || "")).localeCompare(a.date + (a.time || "")));
    const pendingAppt = pendingAppts[0] || null;
    const pendingApptCount = pendingAppts.length;
    const otherLessons = st.otherLessons || {};
    const otherTotal = OTHER_INSTRUCTORS.reduce((sum, name) => sum + (Number(otherLessons[name]) || 0), 0);
    const otherMinutes = otherTotal * OTHER_LESSON_MINUTES;
    const totalTeachingHours = Math.round((st.lessons.reduce((a, l) => a + l.duration, 0) + otherMinutes) / 45 * 10) / 10;

    function updateStudentExam(patch) {
      updateStudents(prev => prev.map(s => s.id === st.id ? { ...s, ...patch } : s));
      setSelectedStudent(prev => prev && prev.id === st.id ? { ...prev, ...patch } : prev);
    }

    function sendExtraLessonsViber() {
      if (!managerPhone) { alert("Ρύθμισε πρώτα το τηλέφωνο της υπεύθυνης στις Ρυθμίσεις (⚙️)."); return; }
      const n = st.extraLessons;
      const msg = `Ο εκπαιδευόμενος: ${st.name}\n\nΧρειάζεται ${n} επιπλέον μάθημα${n === 1 ? "" : "τα"} πριν τις εξετάσεις.`;
      try { navigator.clipboard && navigator.clipboard.writeText(msg); } catch(e) {}
      const phone = managerPhone.replace(/[^0-9+]/g, "");
      const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) && !window.MSStream;
      const sep = isIOS ? "&" : "?";
      const url = `sms:${phone}${sep}body=${encodeURIComponent(msg)}`;
      window.location.href = url;
      updateStudentExam({ extraLessonsSent: true });
    }

    return (
      <div style={s.page}>
        <div style={s.header}>
          <div style={{maxWidth:600, margin:"0 auto", display:"flex", alignItems:"center", gap:12}}>
            <button style={s.back} onClick={() => setView("home")}>‹ Πίσω</button>
            <div style={{flex:1}}>
              <div style={s.appTitle}>{st.name} {st.type === "retrain" && <span style={s.typeBadge}>🔄 Μετεκπ.</span>} {st.automatic && <span style={s.autoBadge}>⚙️ Αυτόματο</span>} {st.completed && <span style={s.completedBadge}>✅ Ολοκλήρωσε</span>} {st.examDate && <ExamBadge date={st.examDate}/>}</div>
              {st.phone && <div style={s.appSub}>{st.phone}</div>}
              {st.job && <div style={s.appSub}>💼 {st.job}</div>}
            </div>
            <StatusBadge />
            <div style={{position:"relative", flexShrink:0}}>
              <button style={s.settingsBtn} onClick={() => setShowHeaderMenu(v => !v)}>⋮</button>
              {showHeaderMenu && (
                <div style={s.headerMenu}>
                  <button style={s.headerMenuItem} onClick={() => { setShowHeaderMenu(false); setView("schedule"); }}>📅 Πρόγραμμα</button>
                  <button style={s.headerMenuItem} onClick={() => { setShowHeaderMenu(false); startAddLesson(); }}>＋ Νέο Μάθημα</button>
                  <button style={s.headerMenuItem} onClick={() => { setShowHeaderMenu(false); setView("sounds"); }}>🔊 Φωνητικές Οδηγίες</button>
                  <button style={s.headerMenuItem} onClick={() => { setShowHeaderMenu(false); setQuestionsReturn(view); setView("questions"); }}>❓ Ερωτήσεις εξέτασης</button>
                  <button style={s.headerMenuItem} onClick={() => { setShowHeaderMenu(false); const el = document.getElementById('student-bottom'); if (el) el.scrollIntoView({behavior:'smooth'}); }}>⬇️ Μετάβαση κάτω</button>
                </div>
              )}
            </div>
          </div>
        </div>
        <div style={s.container}>
          {pendingAppt && (
            <button style={s.smartLessonBtn} onClick={() => convertScheduleToLesson(pendingAppt, "student")}>
              {pendingAppt.date === today()
                ? `✓ Καταχώρηση σημερινού μαθήματος (${pendingAppt.time})`
                : `✓ Καταχώρηση μαθήματος ${formatDate(pendingAppt.date)} (${pendingAppt.time})`}
              {pendingApptCount > 1 && <span style={{fontSize:11, fontWeight:600, opacity:0.9}}>{`  +${pendingApptCount - 1} ακόμα μη καταχωρημένα`}</span>}
            </button>
          )}
          {st.notes && <NotesToggle notes={st.notes} />}
          <div style={s.summaryRow}>
            <div style={s.summaryBox}><div style={s.summaryNum}>{st.lessons.length + otherTotal}</div><div style={s.summaryLbl}>Μαθήματα</div></div>
            <div style={s.summaryBox}><div style={s.summaryNum}>{totalTeachingHours}</div><div style={s.summaryLbl}>Διδακτικές ώρες</div></div>
          </div>
          {otherTotal > 0 && (
            <div style={{fontSize:11, color:"#888", marginTop:-6}}>
              Εκ των οποίων {otherTotal} μαθήματα με άλλους δασκάλους ({OTHER_INSTRUCTORS.filter(n => otherLessons[n] > 0).map(n => `${n}: ${otherLessons[n]}`).join(", ")}) = {Math.round(otherMinutes / 45 * 10) / 10} διδακτικές ώρες ({OTHER_LESSON_MINUTES + "'"} το καθένα)
            </div>
          )}
          {(() => {
            const simLessons = st.lessons.filter(l => l.simulation).sort((a, b) => b.date.localeCompare(a.date));
            if (simLessons.length === 0) return null;
            const sm = simLessons[0].simulation.summary;
            return <div style={{fontSize:12, color:"#666"}}>🎯 Τελευταία προσομοίωση ({formatDate(simLessons[0].date)}): <span style={{color:"#2e7d32", fontWeight:700}}>✓ {sm.ok}</span> • <span style={{color:"#c62828", fontWeight:700}}>✗ {sm.fail}</span></div>;
          })()}
          {(() => {
            const pct = completionPct(st, exercises, routes);
            if (pct === null) return null;
            return (
              <div style={s.progressWrap}>
                <div style={{display:"flex", justifyContent:"space-between", marginBottom:5}}>
                  <span style={s.progressLbl}>Ολοκλήρωση υποχρεωτικών</span>
                  <span style={{...s.progressLbl, color: pct === 100 ? "#2e7d32" : "#1565c0", fontWeight:800}}>{pct}%</span>
                </div>
                <div style={s.progressTrack}>
                  <div style={{...s.progressFill, width: pct + "%", background: pct === 100 ? "#2e7d32" : "linear-gradient(90deg,#1a237e,#3949ab)"}}/>
                </div>
              </div>
            );
          })()}
          <ProgressCheck student={st} exercises={exercises} routes={routes} />
          {sorted.length === 0 && <div style={s.empty}><div style={{fontSize:36}}>📋</div><div style={s.emptyText}>Δεν υπάρχουν μαθήματα ακόμα</div></div>}
          {sorted.map((l, idx) => (
            <div key={l.id} style={s.lessonCard}>
              <div style={s.lessonTop}><div>
                <div style={s.lessonDate}>{formatDate(l.date)}</div>
                <div style={s.lessonNum}>Αρ. Μαθήματος: {sorted.length - idx}</div>
                {l.routes.length > 0 && <div style={{display:"flex", flexWrap:"wrap", gap:4, margin:"4px 0 2px"}}>
                  {l.routes.map(r => <span key={r} style={s.routeTitleTag}>🗺️ {r}</span>)}
                </div>}
                <div style={s.lessonDur}>{l.duration} λεπτά</div>
              </div></div>
              {l.exercises.length > 0 && (
                <div>
                  <button style={s.lessonTagsToggle} onClick={() => setOpenLessonTags(p => ({ ...p, [l.id]: !p[l.id] }))}>
                    <span>{`🧩 ${l.exercises.length} ${l.exercises.length === 1 ? "δοκιμασία" : "δοκιμασίες"}`}</span>
                    <span>{openLessonTags[l.id] ? "▴" : "▾"}</span>
                  </button>
                  {openLessonTags[l.id] && <div style={{...s.tags, marginTop:8}}>{l.exercises.map(e => <span key={e} style={s.tag}>{e}</span>)}</div>}
                </div>
              )}
              {l.simulation && <div>
                <div style={{fontSize:11,fontWeight:600,color:"#888",textTransform:"uppercase",marginBottom:3}}>ΠΡΟΣΟΜΟΙΩΣΗ ΕΞΕΤΑΣΗΣ:</div>
                <SimSummary sum={l.simulation.summary}/>
              </div>}
              {l.notes && <div>
                <div style={{fontSize:11,fontWeight:600,color:"#888",textTransform:"uppercase",marginBottom:3}}>ΣΗΜΕΙΩΣΕΙΣ:</div>
                <div style={s.lessonNotes}>{l.notes}</div>
              </div>}
              <div style={s.lessonActions}>
                <button style={s.editBtn} onClick={() => startEditLesson(l)}>Επεξεργασία</button>
                <button style={s.delBtn} onClick={() => deleteLesson(l.id)}>Διαγραφή</button>
              </div>
            </div>
          ))}
          <div style={{display:"flex", flexDirection:"column", gap:12}}>
            <div style={s.formCard}>
              <button style={s.cardToggle} onClick={() => setShowExamCard(v => !v)}>
                <span style={{flex:1, textAlign:"left"}}>
                  🎓 Εξετάσεις
                  {(() => {
                    const bookedCount = (st.bookedLessons || []).filter(b => b.date >= today()).length;
                    if (!st.examDate && bookedCount === 0) return <span style={{display:"block", fontSize:12, fontWeight:600, color:"#999", marginTop:2}}>Δεν έχει οριστεί ημερομηνία</span>;
                    return (
                      <span style={{display:"flex", alignItems:"center", flexWrap:"wrap", gap:4, fontSize:12, fontWeight:600, color:"#666", marginTop:4}}>
                        {st.examDate && <ExamBadge date={st.examDate}/>}
                        {bookedCount > 0 && <span>{`📋 ${bookedCount} κλεισμένα μαθήματα`}</span>}
                      </span>
                    );
                  })()}
                </span>
                <span>{showExamCard ? "▴" : "▾"}</span>
              </button>
              {showExamCard && <>
                <label style={s.label}>Ημερομηνία εξέτασης</label>
                <input type="date" style={{...s.input, maxWidth:"100%"}} value={st.examDate || ""} onChange={e => updateStudentExam({ examDate: e.target.value })}/>
                <BookedLessons student={st} onChange={list => updateStudentExam({ bookedLessons: list })}/>
              </>}
            </div>

            <div style={s.formCard}>
              <button style={s.cardToggle} onClick={() => setShowOtherCard(v => !v)}>
                <span style={{flex:1, textAlign:"left"}}>
                  🧑‍🏫 Μαθήματα με άλλους δασκάλους
                  {(otherTotal > 0 || (st.otherRoutes || []).length > 0) && (
                    <span style={{display:"block", fontSize:12, fontWeight:600, color:"#666", marginTop:2}}>
                      {[otherTotal > 0 ? `${otherTotal} μαθήματα` : null, (st.otherRoutes || []).length > 0 ? `${(st.otherRoutes || []).length} διαδρομές` : null].filter(Boolean).join(" • ")}
                    </span>
                  )}
                </span>
                <span>{showOtherCard ? "▴" : "▾"}</span>
              </button>
              {showOtherCard && <>
              <div style={{display:"flex", gap:8, marginTop:10}}>
                {OTHER_INSTRUCTORS.map(name => (
                  <div key={name} style={{flex:1}}>
                    <label style={{...s.label, textAlign:"center", display:"block"}}>{name}</label>
                    <input type="number" min="0" style={{...s.input, textAlign:"center"}}
                      value={otherLessons[name] ?? ""}
                      onChange={e => updateStudentExam({ otherLessons: { ...otherLessons, [name]: e.target.value === "" ? "" : Number(e.target.value) } })}/>
                  </div>
                ))}
              </div>
              <button style={{...s.manageBtn, marginTop:10, textAlign:"left", display:"flex", justifyContent:"space-between"}} onClick={() => setShowOtherRoutes(v => !v)}>
                <span>🗺️ Διαδρομές με άλλους δασκάλους{(st.otherRoutes || []).length > 0 ? ` (${(st.otherRoutes || []).length})` : ""}</span>
                <span>{showOtherRoutes ? "▴" : "▾"}</span>
              </button>
              {showOtherRoutes && (
                <div style={{marginTop:8}}>
                  <div style={{fontSize:11, color:"#888", marginBottom:6}}>Μετράνε ως ολοκληρωμένες στον έλεγχο υποχρεωτικών</div>
                  <div style={s.checkGrid}>
                    {routes.map(r => {
                      const on = (st.otherRoutes || []).includes(r.name);
                      return (
                        <button key={r.name}
                          style={on ? {...s.checkActive, background:"#2e7d32"} : s.checkInactive}
                          onClick={() => updateStudentExam({ otherRoutes: on ? (st.otherRoutes || []).filter(n => n !== r.name) : [...(st.otherRoutes || []), r.name] })}
                        >{r.name}</button>
                      );
                    })}
                  </div>
                </div>
              )}
              </>}
            </div>

            <div style={s.formCard}>
              <button style={s.cardToggle} onClick={() => setShowSecretaryCard(v => !v)}>
                <span style={{flex:1, textAlign:"left"}}>
                  📨 Ενημέρωση γραμματείας
                  {st.extraLessons > 0 ? (
                    <span style={{display:"block", fontSize:12, fontWeight:600, marginTop:2, color: st.extraLessonsSent ? "#2e7d32" : "#e65100"}}>
                      {st.extraLessonsSent ? `✓ Απεστάλη (${st.extraLessons} επιπλέον μαθήματα)` : `⏳ ${st.extraLessons} επιπλέον μαθήματα — δεν έχει σταλεί`}
                    </span>
                  ) : (
                    <span style={{display:"block", fontSize:12, fontWeight:600, color:"#999", marginTop:2}}>Δεν έχουν οριστεί επιπλέον μαθήματα</span>
                  )}
                </span>
                <span>{showSecretaryCard ? "▴" : "▾"}</span>
              </button>
              {showSecretaryCard && <>
              <label style={s.label}>Επιπλέον μαθήματα (πέρα από τα υποχρεωτικά)</label>
              <input type="number" min="0" style={s.input} value={st.extraLessons ?? ""} onChange={e => updateStudentExam({ extraLessons: e.target.value === "" ? "" : Number(e.target.value), extraLessonsSent: false })}/>
              {st.extraLessons > 0 && (
                st.extraLessonsSent ? (
                  <div style={s.sentTag}>✓ Απεστάλη ({st.extraLessons} μαθήματα)</div>
                ) : (
                  <button style={s.viberBtn} onClick={sendExtraLessonsViber}>📱 Αποστολή SMS</button>
                )
              )}
              </>}
            </div>

            <div style={s.formCard}>
              <button style={s.cardToggle} onClick={() => setShowCompleteCard(v => !v)}>
                <span style={{flex:1, textAlign:"left"}}>
                  🎓 Ολοκλήρωση Εκπαίδευσης
                  <span style={{display:"block", fontSize:12, fontWeight:600, marginTop:2, color: st.completed ? "#2e7d32" : "#999"}}>
                    {st.completed ? "✅ Ολοκλήρωσε την εκπαίδευση" : "Σε εξέλιξη"}
                  </span>
                </span>
                <span>{showCompleteCard ? "▴" : "▾"}</span>
              </button>
              {showCompleteCard && <div style={{marginTop:10}}>{st.completed ? (
                <button style={s.paidTagBtn} onClick={() => setConfirmDialog({
                  message: "Να αναιρεθεί η ολοκλήρωση εκπαίδευσης του μαθητή;",
                  confirmLabel: "Ναι",
                  cancelLabel: "Άκυρο",
                  onConfirm: () => updateStudentExam({ completed: false })
                })}>✓ Ολοκλήρωσε την εκπαίδευση</button>
              ) : (
                <button style={s.completeBtn} onClick={() => setConfirmDialog({
                  message: `Να μαρκαριστεί ο/η ${st.name} ως μαθητής που ολοκλήρωσε την εκπαίδευση;`,
                  confirmLabel: "Ναι",
                  cancelLabel: "Άκυρο",
                  onConfirm: () => updateStudentExam({ completed: true })
                })}>🎓 Σήμανση Ολοκλήρωσης</button>
              )}</div>}
            </div>
            <div id="student-bottom" style={{display:"flex", gap:10}}>
              <button style={{...s.editBtn, padding:"13px", fontSize:14, flex:1, borderRadius:12}} onClick={() => startEditStudent(st)}>✏️ Επεξεργασία Στοιχείων</button>
              <button style={{...s.btnDanger, marginTop:0, flex:1}} onClick={() => deleteStudent(st.id)}>Διαγραφή Μαθητή</button>
            </div>
          </div>
        </div>
      </div>
    );
  }

  if (view === "editStudent" && selectedStudent) return (
    <div style={s.page}>
      <div style={s.header}><div style={s.headerInner}><button style={s.back} onClick={() => setView("student")}>‹ Πίσω</button><div style={s.appTitle}>Επεξεργασία Στοιχείων</div></div></div>
      <div style={s.container}><div style={s.formCard}>
        <label style={s.label}>Ονοματεπώνυμο</label><input style={s.input} value={editStudentName} onChange={e => setEditStudentName(e.target.value)}/>
        <label style={s.label}>Τηλέφωνο</label><input style={s.input} value={editStudentPhone} onChange={e => setEditStudentPhone(e.target.value)}/>
        <label style={s.label}>Επάγγελμα</label><input style={s.input} value={editStudentJob} onChange={e => setEditStudentJob(e.target.value)}/>
        <label style={s.label}>Τύπος Μαθητή</label>
        <div style={{display:"flex", gap:8, marginBottom:12}}>
          <button style={{...(editStudentType === "new" ? s.modeActive : s.modeInactive), fontSize:13, padding:"10px 6px"}} onClick={() => setEditStudentType("new")}>🆕 Νέος</button>
          <button style={{...(editStudentType === "retrain" ? s.modeActive : s.modeInactive), fontSize:13, padding:"10px 6px"}} onClick={() => setEditStudentType("retrain")}>🔄 Μετεκπαίδευση</button>
        </div>
        <label style={s.label}>Κιβώτιο Ταχυτήτων</label>
        <div style={{display:"flex", gap:8, marginBottom:12}}>
          <button style={{...(!editStudentAutomatic ? s.modeActive : s.modeInactive), fontSize:13, padding:"10px 6px"}} onClick={() => setEditStudentAutomatic(false)}>🕹️ Χειροκίνητο</button>
          <button style={{...(editStudentAutomatic ? s.modeActive : s.modeInactive), fontSize:13, padding:"10px 6px"}} onClick={() => setEditStudentAutomatic(true)}>⚙️ Αυτόματο</button>
        </div>
        <label style={s.label}>Σημειώσεις</label><textarea style={{...s.input, height:70, resize:"vertical"}} value={editStudentNotes} onChange={e => setEditStudentNotes(e.target.value)}/>
        <button style={s.btnPrimary} onClick={saveStudent}>Αποθήκευση</button>
      </div></div>
    </div>
  );

  if (view === "addLesson") {
    function handleBack() {
      if (convertingSchedId) {
        setConvertingSchedId(null);
        setView(convertReturnView || "schedule");
        setConvertReturnView(null);
        return;
      }
      if (editLesson) {
        setConfirmDialog({
          message: "Να αποθηκευτούν οι αλλαγές;",
          confirmLabel: "Αποθήκευση",
          cancelLabel: "Απόρριψη",
          onConfirm: () => { saveLesson(); },
          onCancel: () => { setView("student"); }
        });
      } else {
        setView("student");
      }
    }
    function toggleRouteWithDefaults(route) {
      if (lessonRoutes.includes(route.name)) {
        const remainingRoutes = lessonRoutes.filter(n => n !== route.name);
        const stillNeeded = new Set();
        remainingRoutes.forEach(rn => {
          const rObj = routes.find(r => r.name === rn);
          (rObj && rObj.defaultExercises || []).forEach(ex => stillNeeded.add(ex));
        });
        const toRemove = (route.defaultExercises || []).filter(ex => !stillNeeded.has(ex));
        setLessonRoutes(remainingRoutes);
        if (toRemove.length > 0) {
          setLessonExercises(prev => prev.filter(ex => !toRemove.includes(ex)));
        }
      } else {
        setLessonRoutes([...lessonRoutes, route.name]);
        const defs = route.defaultExercises || [];
        if (defs.length > 0) {
          setLessonExercises(prev => {
            const merged = [...prev];
            defs.forEach(d => { if (!merged.includes(d)) merged.push(d); });
            return merged;
          });
        }
      }
    }
    return (
    <div style={s.page}>
      <div style={s.header}><div style={s.headerInner}><button style={s.back} onClick={handleBack}>‹ Πίσω</button><div style={s.appTitle}>{editLesson ? "Επεξεργασία Μαθήματος" : "Νέο Μάθημα"}</div></div></div>
      <div style={s.container}><div style={s.formCard}>
        <label style={s.label}>Ημερομηνία</label><input type="date" style={s.input} value={lessonDate} onChange={e => setLessonDate(e.target.value)}/>
        <label style={s.label}>Διάρκεια (λεπτά)</label><input type="number" style={s.input} value={lessonDuration} onChange={e => setLessonDuration(e.target.value === "" ? "" : Number(e.target.value))}/>
        <label id="lesson-routes-section" style={s.label}>Διαδρομές</label>
        <div style={{fontSize:11, color:"#888", marginTop:-4, marginBottom:4}}>Επιλέγοντας διαδρομή προτείνονται αυτόματα οι συνηθισμένες δοκιμασίες της· αποεπιλέγοντάς την, αφαιρούνται κι αυτές (εκτός αν χρειάζονται για άλλη επιλεγμένη διαδρομή)</div>
        <div style={s.checkGrid}>{routes.map(r => <button key={r.name} style={lessonRoutes.includes(r.name) ? {...s.checkActive, background:"#2e7d32"} : s.checkInactive} onClick={() => toggleRouteWithDefaults(r)}>{r.name}</button>)}</div>
        <label style={s.label}>Δοκιμασίες</label>
        <div style={s.checkGrid}>{exercises.map(ex => <button key={ex.name} style={lessonExercises.includes(ex.name) ? s.checkActive : s.checkInactive} onClick={() => toggleArr(lessonExercises, setLessonExercises, ex.name)}>{ex.name}</button>)}</div>
        <label style={s.label}>Προσομοίωση εξέτασης</label>
        <button style={lessonIsSim ? s.simToggleOn : s.simToggleOff} onClick={() => setLessonIsSim(v => !v)}>
          🎯 {lessonIsSim ? "Ενεργή — πάτησε για απενεργοποίηση" : "Ενεργοποίηση προσομοίωσης"}
        </button>
        {lessonIsSim && <SimulationEditor exercises={exercises} results={lessonSimResults} onChange={setLessonSimResults}/>}
        <label style={s.label}>Σημειώσεις</label>
        <textarea style={{...s.input, height:80, resize:"vertical"}} placeholder="π.χ. Καλή πρόοδος στις στροφές..." value={lessonNotes} onChange={e => setLessonNotes(e.target.value)}/>
        <button style={s.btnPrimary} onClick={saveLesson}>Αποθήκευση</button>
      </div></div>
    </div>
    );
  }

  if (view === "schedule") {
    function shiftDay(delta) {
      setSchedViewDate(shiftDateStr(schedViewDate, delta));
    }
    const dayEntries = schedule
      .filter(e => e.date === schedViewDate)
      .sort((a,b) => (a.time||"").localeCompare(b.time||""));
    const isToday = schedViewDate === today();
    const isPastDay = schedViewDate < today();
    const dayCollected = dayEntries.reduce((sum, e) => sum + (e.paid ? sumMoney(e.notes) : 0), 0);
    const dayFeeTotal = dayEntries.reduce((sum, e) => sum + lessonFee(e), 0);
    const dayHasMoney = dayEntries.some(e => hasMoney(e.notes));
    const dayFuel = fuel[schedViewDate] || null;
    const dayFuelTotal = dayFuel ? (Number(dayFuel.petrol) || 0) + (Number(dayFuel.lpg) || 0) : 0;
    const dayDiff = Math.round((dayCollected - dayFeeTotal - dayFuelTotal) * 100) / 100;
    function openFuelForm() {
      setFuelPetrol(dayFuel && dayFuel.petrol ? String(dayFuel.petrol) : "");
      setFuelLpg(dayFuel && dayFuel.lpg ? String(dayFuel.lpg) : "");
      setFuelDate(schedViewDate); setFuelMsg(""); setShowFuelForm(true); setShowSchedForm(false); setShowSmsImport(false);
    }
    const unregCount = getUnregistered(schedule).length;
    const unknownVisits = visits ? Object.values(visits).filter(d => !d.mine).length : 0;

    const smsParsed = smsText.trim() ? parseSms(smsText) : null;
    const smsEffectiveDate = smsDate || (smsParsed && smsParsed.weekdayIdx !== null ? nextDateForWeekday(smsParsed.weekdayIdx) : today());

    function matchStudent(name) {
      const n = normalizeGreek(name).trim();
      if (!n) return null;
      return students.find(st => {
        if (st.completed) return false;
        const sn = normalizeGreek(st.name);
        return sn.includes(n) || n.split(" ").some(w => w.length >= 3 && sn.includes(w));
      }) || null;
    }

    function resolveEntryStudent(en, i) {
      if (smsOverrides[i] === "none") return null;
      if (smsOverrides[i]) return students.find(s => String(s.id) === String(smsOverrides[i])) || null;
      return matchStudent(en.name);
    }

    function importSms() {
      if (!smsParsed || smsParsed.entries.length === 0) return;
      const base = Date.now();
      const newEntries = smsParsed.entries.map((en, i) => {
        const stu = resolveEntryStudent(en, i);
        return {
          id: base + i,
          date: smsEffectiveDate,
          time: en.time,
          studentId: stu ? stu.id : null,
          studentName: stu ? stu.name : titleCaseGreek(en.name),
          duration: en.duration,
          notes: en.notes || "",
        };
      });
      updateSchedule([...schedule, ...newEntries]);
      setSchedViewDate(smsEffectiveDate);
      setSmsText(""); setSmsDate(""); setShowSmsImport(false); setSmsOverrides({});
    }

    return (
      <div style={s.page}>
        <div style={s.header}><div style={s.headerInner}>
          <div style={{flex:1}}><div style={s.appTitle}>📅 Ημερήσιο Πρόγραμμα</div></div>
          <StatusBadge />
          <div style={{position:"relative", flexShrink:0}}>
            <button style={s.settingsBtn} onClick={() => setShowHeaderMenu(v => !v)}>⋮</button>
            {(unregCount > 0 || unknownVisits > 0) && !showHeaderMenu && <span style={s.redDot}/>}
            {showHeaderMenu && (
              <div style={s.headerMenu}>
                <button style={s.headerMenuItem} onClick={() => { setShowHeaderMenu(false); setView("home"); }}>👥 Μαθητές</button>
                <button style={s.headerMenuItem} onClick={() => { setShowHeaderMenu(false); setSchedDate(schedViewDate); setEditSchedId(null); setShowSchedForm(true); setShowSmsImport(false); }}>＋ Νέο Ραντεβού</button>
                <button style={s.headerMenuItem} onClick={() => { setShowHeaderMenu(false); setShowSmsImport(true); setShowSchedForm(false); }}>📩 Εισαγωγή από SMS</button>
                <button style={s.headerMenuItem} onClick={() => { setShowHeaderMenu(false); openFuelForm(); }}>⛽ Καύσιμα ημέρας</button>
                <button style={s.headerMenuItem} onClick={() => { setShowHeaderMenu(false); setView("unregistered"); }}>⏳ Μη καταχωρημένα{unregCount > 0 ? ` (${unregCount})` : ""}</button>
                <button style={s.headerMenuItem} onClick={() => { setShowHeaderMenu(false); setView("income"); }}>📊 Έσοδα</button>
                <button style={s.headerMenuItem} onClick={() => { setShowHeaderMenu(false); setVisitsReturn(view); setView("visits"); loadVisits(); }}>🕵️ Επισκέψεις{unknownVisits > 0 ? ` (${unknownVisits} άγνωστες)` : ""}</button>
                <button style={s.headerMenuItem} onClick={() => { setShowHeaderMenu(false); setConfirmDialog({ message: "Να γίνει αποσύνδεση;", confirmLabel: "Αποσύνδεση", cancelLabel: "Άκυρο", onConfirm: doSignOut }); }}>🚪 Αποσύνδεση</button>
              </div>
            )}
          </div>
        </div></div>
        <div style={s.container}>

          {/* Day navigator */}
          <div style={s.dayNav}>
            <button style={s.dayNavBtn} onClick={() => shiftDay(-1)}>‹</button>
            <div style={{flex:1, display:"flex", flexDirection:"column", alignItems:"center", justifyContent:"center", padding:"0 6px", minWidth:0, gap:3}}>
              <div style={s.dayNavDate}>{formatDate(schedViewDate)}</div>
              <div style={{display:"flex", alignItems:"center", gap:4, flexWrap:"nowrap", justifyContent:"center"}}>
                {isToday && <span style={s.todayTag}>Σήμερα</span>}
                {dayEntries.length > 0 && <span style={s.countBadge}>{dayEntries.length} μαθ.</span>}
                {dayEntries.length > 0 && <span style={s.hoursBadge}>{Math.round(dayEntries.reduce((sum,e) => sum + (e.duration != null ? e.duration : 90), 0) / 45)} δ.ω.</span>}
                {dayEntries.length > 0 && <span style={s.feeBadge}>{formatEuro(dayEntries.reduce((sum,e) => sum + lessonFee(e), 0))}</span>}
              </div>
              {(dayHasMoney || dayFuelTotal > 0) && (
                <div style={{display:"flex", justifyContent:"center", flexWrap:"wrap", gap:6}}>
                  {dayHasMoney && <span style={s.collectedBadge}>{`💰 ${formatEuro(dayCollected)} εισπράξεις`}</span>}
                  {dayFuelTotal > 0 && <span style={{...s.fuelBadge, cursor:"pointer"}} onClick={openFuelForm}>{`⛽ ${formatEuro(dayFuelTotal)} καύσιμα`}</span>}
                  <span style={dayDiff > 0 ? s.diffBadgeUp : dayDiff < 0 ? s.diffBadgeDown : s.diffBadgeZero}>
                    {dayDiff > 0 ? `⚖️ +${formatEuro(dayDiff)} προς σχολή` : dayDiff < 0 ? `⚖️ ${formatEuro(dayDiff)} σου οφείλονται` : "⚖️ 0€ ισοσκελισμένο"}
                  </span>
                </div>
              )}
            </div>
            <button style={s.dayNavBtn} onClick={() => shiftDay(1)}>›</button>
          </div>
          {!isToday && (
            <button style={s.todayBtn} onClick={() => setSchedViewDate(today())}>Επιστροφή στο Σήμερα</button>
          )}

          {/* Fuel for the day */}
          {showFuelForm && (
            <div style={s.formCard}>
              <div style={s.sectionTitle}>{`⛽ Καύσιμα — ${formatDate(fuelDate)}`}</div>
              <div style={{fontSize:12, color:"#888", lineHeight:1.5}}>Ό,τι πλήρωσες εσύ για το αυτοκίνητο της σχολής. Αφαιρείται από όσα οφείλεις στη σχολή στην εκκαθάριση της ημέρας.</div>
              <div style={s.row2}>
                <div style={{flex:1, minWidth:0}}>
                  <label style={s.label}>Βενζίνη (€)</label>
                  <input type="number" inputMode="decimal" min="0" step="0.01" style={s.input} placeholder="0" value={fuelPetrol} onChange={e => setFuelPetrol(e.target.value)}/>
                </div>
                <div style={{flex:1, minWidth:0}}>
                  <label style={s.label}>Υγραέριο (€)</label>
                  <input type="number" inputMode="decimal" min="0" step="0.01" style={s.input} placeholder="0" value={fuelLpg} onChange={e => setFuelLpg(e.target.value)}/>
                </div>
              </div>
              {fuelMsg && <div style={{fontSize:12, fontWeight:600, color:"#c62828"}}>{fuelMsg}</div>}
              <div style={{display:"flex", gap:8, marginTop:4}}>
                <button style={{...s.dialogCancel, flex:1}} onClick={() => setShowFuelForm(false)}>Ακύρωση</button>
                <button style={{...s.btnPrimary, flex:1, marginTop:0}} onClick={async () => { if (await saveFuel(fuelDate, fuelPetrol, fuelLpg)) setShowFuelForm(false); }}>Αποθήκευση</button>
              </div>
            </div>
          )}

          {/* SMS import */}
          {showSmsImport && (
            <div style={s.formCard}>
              <div style={s.sectionTitle}>📩 Εισαγωγή από SMS</div>
              <label style={s.label}>Επικόλλησε το μήνυμα</label>
              <textarea style={{...s.input, height:120, resize:"vertical", fontFamily:"monospace", fontSize:13}}
                placeholder={"ΠΑΡΑΣΚΕΥΗ\n9:30 ΝΙΚΟΣ (3)\n11:00 ΕΙΡΗΝΗ (6)..."}
                value={smsText} onChange={e => setSmsText(e.target.value)}/>
              <label style={s.label}>Ημερομηνία ραντεβού</label>
              <input type="date" style={{...s.input, maxWidth:"100%"}} value={smsEffectiveDate} onChange={e => setSmsDate(e.target.value)}/>
              {smsParsed && smsParsed.entries.length > 0 && (
                <div style={{marginTop:10}}>
                  <div style={{fontSize:12, fontWeight:700, color:"#555", marginBottom:6}}>Προεπισκόπηση ({smsParsed.entries.length} ραντεβού):</div>
                  {smsParsed.entries.map((en, i) => {
                    const stu = resolveEntryStudent(en, i);
                    return (
                      <div key={i} style={{fontSize:13, padding:"6px 8px", background:"#f8f9ff", borderRadius:8, marginBottom:4}}>
                        <div>
                          <b>{en.time}</b> ({en.duration + "'"}) — {stu ? <><span style={{color:"#2e7d32"}}>✓ {stu.name}</span><StudentBadges st={stu}/></> : <span style={{color:"#e65100"}}>⚠ {en.name} (νέο όνομα)</span>}
                          {en.notes && <span style={{color:"#888"}}> • {en.notes}</span>}
                        </div>
                        <div style={{marginTop:5}}>
                          <StudentPicker
                            students={students}
                            value={smsOverrides[i] || ""}
                            onChange={v => setSmsOverrides(prev => ({ ...prev, [i]: v || undefined }))}
                            extraOptions={[
                              { value: "", label: `Αυτόματη αντιστοίχιση (${en.name})` },
                              { value: "none", label: "— Νέο όνομα (χωρίς αντιστοίχιση) —" },
                            ]}
                          />
                        </div>
                      </div>
                    );
                  })}
                  <div style={{fontSize:11, color:"#888", marginTop:4}}>✓ = αντιστοιχήθηκε με μαθητή σου, ⚠ = δεν βρέθηκε μαθητής. Οι ολοκληρωμένοι μαθητές δεν αντιστοιχίζονται αυτόματα — επίλεξέ τους χειροκίνητα από τη λίστα αν χρειάζεται.</div>
                </div>
              )}
              <div style={{display:"flex", gap:10, marginTop:12}}>
                <button style={{...s.btnPrimary, marginTop:0}} onClick={importSms} disabled={!smsParsed || smsParsed.entries.length === 0}>Εισαγωγή</button>
                <button style={{...s.dialogCancel, flex:1}} onClick={() => { setShowSmsImport(false); setSmsText(""); setSmsDate(""); setSmsOverrides({}); }}>Ακύρωση</button>
              </div>
            </div>
          )}

          {/* New appointment form (collapsible) */}
          {showSchedForm && (
            <div id="sched-form" style={s.formCard}>
              <div style={s.sectionTitle}>{editSchedId ? "Επεξεργασία Ραντεβού" : "Νέο Ραντεβού"}</div>
              <div style={s.row2}>
                <div style={{flex:1, minWidth:0}}>
                  <label style={s.label}>Ημερομηνία</label>
                  <input type="date" style={{...s.input, maxWidth:"100%"}} value={schedDate} onChange={e => setSchedDate(e.target.value)}/>
                </div>
                <div style={{flex:1, minWidth:0}}>
                  <label style={s.label}>Ώρα</label>
                  <input type="time" style={{...s.input, textAlign:"left", maxWidth:"100%"}} value={schedTime} onChange={e => setSchedTime(e.target.value)}/>
                </div>
              </div>
              <label style={s.label}>Μαθητής</label>
              <StudentPicker students={students} value={schedStudentId} onChange={setSchedStudentId} placeholder="— Επίλεξε μαθητή —"/>
              <label style={s.label}>Διάρκεια (λεπτά)</label>
              <input type="number" style={s.input} value={schedDuration} onChange={e => setSchedDuration(e.target.value === "" ? "" : Number(e.target.value))}/>
              {schedTime && <div style={{fontSize:13, color:"#888", marginTop:4}}>Λήξη: {addMinutesToTime(schedTime, schedDuration)}</div>}
              <label style={s.label}>Σημειώσεις</label>
              <textarea style={{...s.input, height:60, resize:"vertical"}} placeholder="π.χ. Συνάντηση στο πάρκινγκ..." value={schedNotes} onChange={e => setSchedNotes(e.target.value)}/>
              <div style={{display:"flex", gap:10, marginTop:12}}>
                <button style={{...s.btnPrimary, marginTop:0}} onClick={addScheduleEntry}>{editSchedId ? "Αποθήκευση" : "Προσθήκη"}</button>
                <button style={{...s.dialogCancel, flex:1}} onClick={closeSchedForm}>Ακύρωση</button>
              </div>
            </div>
          )}

          {/* Day entries */}
          {dayEntries.length === 0 && (
            <div style={s.empty}><div style={{fontSize:36}}>📭</div><div style={s.emptyText}>Κανένα μάθημα αυτή την ημέρα</div></div>
          )}
          {dayEntries.map(e => {
            const studentExists = students.some(x => String(x.id) === String(e.studentId));
            const stuFull = studentExists ? students.find(x => String(x.id) === String(e.studentId)) : null;
            const faded = isPastDay || e.converted;
            const fade = { opacity: faded ? 0.55 : 1 };
            return (
              <div key={e.id} style={{...s.lessonCard, background: faded ? "#f7f8fb" : s.lessonCard.background}}>
                <div style={{display:"flex", justifyContent:"space-between", alignItems:"center", ...fade}}>
                  <div style={{display:"flex", alignItems:"center", gap:10, flex:1, minWidth:0}}>
                    <div style={{display:"flex", flexDirection:"column", alignItems:"center", minWidth:52, flexShrink:0}}>
                      <div style={s.schedTimeBig}>{e.time}</div>
                      {e.duration > 0 && <div style={s.schedEndTime}>έως {addMinutesToTime(e.time, e.duration)}</div>}
                    </div>
                    <div style={{display:"flex", alignItems:"center", gap:5, minWidth:0, flexWrap:"wrap", rowGap:2}}>
                      <span style={{display:"flex", alignItems:"center", gap:5, minWidth:0}}>
                        <span style={{flexShrink:0}}>👤</span>
                        <span style={{...(studentExists ? s.schedStudent : s.schedStudentGone), minWidth:0, wordBreak:"break-word", ...(hasMoney(e.notes) ? {color:"#c62828"} : {})}}
                          onClick={() => studentExists && openStudentFromSchedule(e.studentId)}>
                          {e.studentName}{!studentExists && e.studentId != null && " (διαγραμμένος)"}
                        </span>
                      </span>
                    </div>
                  </div>
                  <div style={{display:"flex", gap:4, marginLeft:8, flexShrink:0}}>
                    <button style={s.editSmallBtn} onClick={() => startEditSchedule(e)}>✏️</button>
                    <button style={s.removeBtn} onClick={() => deleteScheduleEntry(e.id)}>✕</button>
                  </div>
                </div>
                {stuFull && (stuFull.type === "retrain" || stuFull.automatic || stuFull.completed || stuFull.examDate) && (
                  <div style={{display:"flex", flexWrap:"wrap", gap:4, marginTop:-4, paddingLeft:62, ...fade}}>
                    <StudentBadges st={stuFull}/>
                  </div>
                )}
                {e.notes && <div style={{...s.lessonNotes, ...fade}}>{highlightMoney(e.notes)}</div>}
                {hasMoney(e.notes) && (
                  e.paid ? (
                    <button style={{...s.paidTagBtn, ...fade}} onClick={() => setConfirmDialog({
                      message: "Να μαρκαριστεί ξανά ως μη πληρωμένο;",
                      confirmLabel: "Ναι",
                      cancelLabel: "Άκυρο",
                      onConfirm: () => updateSchedule(schedule.map(x => x.id === e.id ? { ...x, paid: false } : x))
                    })}>✓ Πληρώθηκε</button>
                  ) : (
                    <button style={s.payBtn} onClick={() => setConfirmDialog({
                      message: "Να μαρκαριστεί το μάθημα ως πληρωμένο;",
                      confirmLabel: "Ναι",
                      cancelLabel: "Άκυρο",
                      onConfirm: () => updateSchedule(schedule.map(x => x.id === e.id ? { ...x, paid: true } : x))
                    })}>💰 Σήμανση ως πληρωμένο</button>
                  )
                )}
                {studentExists && !e.converted && (
                  <button style={{...s.convertBtn, ...fade}} onClick={() => convertScheduleToLesson(e)}>✓ Καταχώρηση ως μάθημα</button>
                )}
                {e.converted && (
                  <div style={{...s.convertedTag, ...fade}}>✓ Καταχωρήθηκε ως μάθημα</div>
                )}
              </div>
            );
          })}
        </div>
      </div>
    );
  }

  if (view === "sounds") {
    const SOUND_OPTIONS = [["horn","📯 Κόρνα"],["hornDouble","📯 Διπλή κόρνα"],["siren","🚨 Σειρήνα"],["alarm","🚨 Συναγερμός"],["buzzer","⚡ Βομβητής"],["beeps","🔊 Τριπλό μπιπ"]];
    const MODE_OPTIONS = [["both","🔔+🗣️ Ήχος & Φωνή"],["beep","🔔 Ήχος"],["voice","🗣️ Φωνή"]];
    function startEditPhrase(i) {
      const p = phrases[i];
      setEditPhraseIdx(i); setEditPhraseText(p.text); setEditPhraseMode(p.mode || "voice"); setEditPhraseSound(p.sound || "horn");
    }
    function savePhrase() {
      if (!editPhraseText.trim()) return;
      updatePhrases(phrases.map((p, idx) => idx === editPhraseIdx
        ? { text: editPhraseText.trim(), mode: editPhraseMode, sound: editPhraseSound }
        : p));
      setEditPhraseIdx(null);
    }
    function movePhrase(from, to) {
      if (from === null || to === null || from === to) return;
      const next = [...phrases];
      const [moved] = next.splice(from, 1);
      next.splice(to, 0, moved);
      updatePhrases(next);
    }
    function handlePhraseTouchMove(e) {
      if (phraseDragIdx === null) return;
      const touch = e.touches[0];
      const el = document.elementFromPoint(touch.clientX, touch.clientY);
      if (el) {
        const row = el.closest('[data-phrase-idx]');
        if (row) {
          const idx = parseInt(row.getAttribute('data-phrase-idx'));
          if (idx !== phraseOverIdx) setPhraseOverIdx(idx);
        }
      }
    }
    function handlePhraseTouchEnd() {
      if (phraseDragIdx !== null && phraseOverIdx !== null) movePhrase(phraseDragIdx, phraseOverIdx);
      setPhraseDragIdx(null); setPhraseOverIdx(null);
    }
    return (
    <div style={s.page}>
      <div style={s.header}><div style={s.headerInner}>
        <button style={s.back} onClick={() => setView("home")}>‹ Πίσω</button>
        <div style={{flex:1, display:"flex", alignItems:"center", gap:8}}>
          <span style={{fontSize:22}}>🔊</span>
          <div style={{...s.appTitle, lineHeight:1.1}}>Φωνητικές<br/>Οδηγίες</div>
        </div>
      </div></div>
      <div style={s.container}>
        <div style={{fontSize:13, color:"#888"}}>Πάτησε ένα κουμπί για ήχο/εκφώνηση προς τον μαθητή.</div>
        <div style={s.soundGrid}>
          {phrases.map((p, i) => (
            <button key={i} style={s.soundBtn} onClick={() => playFeedback(p)}>
              <span style={s.soundBtnIcon}>{p.mode === "beep" ? "🔔" : p.mode === "both" ? "🔔🗣️" : "🗣️"}</span>
              <span style={s.soundBtnText}>{p.text}</span>
            </button>
          ))}
        </div>

        {editPhraseIdx !== null && (
          <div id="phrase-editor" style={s.formCard}>
            <div style={s.sectionTitle}>Επεξεργασία φράσης</div>
            <label style={s.label}>Κείμενο</label>
            <input style={s.input} value={editPhraseText} onChange={e => setEditPhraseText(e.target.value)}/>
            <label style={s.label}>Λειτουργία</label>
            <div style={{display:"flex", gap:6}}>
              {MODE_OPTIONS.map(([val, lbl]) => (
                <button key={val} style={editPhraseMode === val ? s.modeActive : s.modeInactive} onClick={() => setEditPhraseMode(val)}>{lbl}</button>
              ))}
            </div>
            {editPhraseMode !== "voice" && (
              <div style={{marginTop:10}}>
                <label style={s.label}>Ήχος (πάτησε για ακρόαση)</label>
                <div style={{display:"flex", flexWrap:"wrap", gap:6}}>
                  {SOUND_OPTIONS.map(([val, lbl]) => (
                    <button key={val} style={editPhraseSound === val ? s.soundTypeActive : s.soundTypeInactive}
                      onClick={() => { setEditPhraseSound(val); beep(val); }}>{lbl}</button>
                  ))}
                </div>
              </div>
            )}
            <div style={{display:"flex", gap:10, marginTop:14}}>
              <button style={{...s.btnPrimary, marginTop:0}} onClick={savePhrase}>Αποθήκευση</button>
              <button style={{...s.dialogCancel, flex:1}} onClick={() => setEditPhraseIdx(null)}>Ακύρωση</button>
            </div>
          </div>
        )}

        <button style={s.manageBtn} onClick={() => setShowPhraseManager(v => !v)}>
          ⚙️ {showPhraseManager ? "Κλείσιμο διαχείρισης" : "Διαχείριση φράσεων"}
        </button>
        {showPhraseManager && (
        <div style={s.formCard}>
          <div style={{fontSize:11,color:"#888",marginBottom:6}}>Σύρε από το ≡ για αλλαγή σειράς</div>
          {phrases.map((p, i) => (
            <div key={i} data-phrase-idx={i}
              style={{...s.listRow,
                background: phraseOverIdx===i && phraseDragIdx!==null ? "#e8eaf6" : "transparent",
                opacity: phraseDragIdx===i ? 0.4 : 1,
                borderTop: phraseOverIdx===i && phraseDragIdx!==null && phraseDragIdx>i ? "2px solid #3949ab" : "1px solid transparent",
                borderBottom: phraseOverIdx===i && phraseDragIdx!==null && phraseDragIdx<i ? "2px solid #3949ab" : "1px solid #f0f0f0"}}
              onDragOver={(e)=>{e.preventDefault(); if(phraseOverIdx!==i) setPhraseOverIdx(i);}}
              onDrop={(e)=>{e.preventDefault(); movePhrase(phraseDragIdx, i); setPhraseDragIdx(null); setPhraseOverIdx(null);}}
            >
              <span
                draggable
                onDragStart={()=>setPhraseDragIdx(i)}
                onDragEnd={()=>{setPhraseDragIdx(null); setPhraseOverIdx(null);}}
                onTouchStart={()=>setPhraseDragIdx(i)}
                onTouchMove={handlePhraseTouchMove}
                onTouchEnd={handlePhraseTouchEnd}
                style={s.dragHandle}
                title="Σύρε για αλλαγή σειράς"
              >≡</span>
              <span style={{...s.listItem, flex:1}}>{p.text}</span>
              <div style={{display:"flex", gap:4, flexShrink:0}}>
                <button style={s.editSmallBtn} onClick={() => { startEditPhrase(i); setTimeout(() => { const el = document.getElementById('phrase-editor'); if (el) el.scrollIntoView({behavior:'smooth', block:'center'}); }, 100); }}>✏️</button>
                <button style={s.removeBtn} onClick={() => updatePhrases(phrases.filter((_, idx) => idx !== i))}>✕</button>
              </div>
            </div>
          ))}
          <div style={s.addRow}>
            <input style={{...s.input, flex:1}} placeholder="Νέα φράση..." value={newPhrase}
              onChange={e => setNewPhrase(e.target.value)}
              onKeyDown={e => { if (e.key === "Enter" && newPhrase.trim()) { updatePhrases([...phrases, { text: newPhrase.trim(), mode: "voice", sound: "horn" }]); setNewPhrase(""); } }}/>
            <button style={s.addBtn} onClick={() => { if (newPhrase.trim()) { updatePhrases([...phrases, { text: newPhrase.trim(), mode: "voice", sound: "horn" }]); setNewPhrase(""); } }}>+ Προσθήκη</button>
          </div>
        </div>
        )}
      </div>
    </div>
    );
  }

  if (view === "visits") {
    const myId = getDeviceId();
    const list = Object.entries(visits || {}).map(([id, d]) => ({ id, ...d })).sort((a, b) => (b.last || 0) - (a.last || 0));
    const unknown = list.filter(d => !d.mine).length;
    const fmt = (ms) => ms ? new Date(ms).toLocaleString("el-GR", { day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit" }) : "—";
    return (
      <div style={s.page}>
        <div style={s.header}><div style={s.headerInner}>
          <button style={s.back} onClick={() => setView(visitsReturn || "schedule")}>‹ Πίσω</button>
          <div style={{flex:1}}><div style={s.appTitle}>🕵️ Επισκέψεις</div></div>
          <button style={s.settingsBtn} onClick={loadVisits}>🔄</button>
        </div></div>
        <div style={s.container}>
          <div style={{fontSize:12, color:"#888", lineHeight:1.5}}>
            Κάθε συσκευή που ανοίγει την εφαρμογή καταγράφεται εδώ. Πάτησε «Είναι δική μου» στις δικές σου συσκευές. Ό,τι μένει «Άγνωστη» μπορεί να είναι κάποιος άλλος, ή η δική σου συσκευή σε ανώνυμη καρτέλα ή μετά από καθαρισμό δεδομένων του browser.
          </div>
          {visitsError && <div style={s.simFailureRow}>⚠ Δεν ήταν δυνατή η επικοινωνία με τη βάση. Έλεγξε τους κανόνες του Firestore (να επιτρέπουν το έγγραφο app/visits).</div>}
          {visits === null && !visitsError && <div style={{fontSize:13, color:"#888"}}>Φόρτωση…</div>}
          {visits !== null && (
            <div style={{fontSize:14, fontWeight:700, color: unknown > 0 ? "#c62828" : "#2e7d32"}}>
              {list.length} συσκευές • {unknown > 0 ? `${unknown} άγνωστες` : "όλες δικές σου"}
            </div>
          )}
          {list.map(d => (
            <div key={d.id} style={d.mine ? s.lessonCard : {...s.lessonCard, border:"1.5px solid #ef9a9a", background:"#fff8f8"}}>
              <div style={{display:"flex", alignItems:"center", flexWrap:"wrap", gap:4}}>
                <span style={{fontWeight:700, color:"#1a237e", fontSize:15}}>{d.ua || "Άγνωστη συσκευή"}</span>
                {d.id === myId && <span style={s.examBadge}>📍 Αυτή η συσκευή</span>}
                {d.mine ? <span style={s.completedBadge}>✅ Δική μου</span> : <span style={s.examBadgeSoon}>⚠ Άγνωστη</span>}
              </div>
              <div style={{fontSize:12, color:"#666", lineHeight:1.6}}>
                Πρώτη φορά: {fmt(d.first)}<br/>
                Τελευταία φορά: {fmt(d.last)}<br/>
                Ανοίγματα: {d.count || 0}<br/>
                {d.em && <>Λογαριασμός: {d.em}<br/></>}
                <span style={{color:"#999"}}>{[d.scr, d.tz, d.lang].filter(Boolean).join(" • ")}</span>
              </div>
              <div style={{display:"flex", gap:8, flexWrap:"wrap"}}>
                {d.mine
                  ? <button style={s.skipBtn} onClick={() => setDeviceMine(d.id, false)}>Δεν είναι δική μου</button>
                  : <button style={{...s.convertBtn, marginTop:0, width:"auto"}} onClick={() => setDeviceMine(d.id, true)}>✓ Είναι δική μου</button>}
                <button style={s.skipBtn} onClick={() => setConfirmDialog({
                  message: "Να διαγραφεί αυτή η συσκευή από το ιστορικό;",
                  confirmLabel: "Διαγραφή",
                  cancelLabel: "Άκυρο",
                  onConfirm: () => deleteDevice(d.id)
                })}>🗑️ Διαγραφή</button>
              </div>
            </div>
          ))}
        </div>
      </div>
    );
  }

  if (view === "questions") {
    const pool = QUESTIONS.map((q, i) => i).filter(i => qCats.length === 0 || qCats.includes(QUESTIONS[i].c));
    const remaining = qDeck.filter(i => pool.includes(i)).length;
    const cur = qCurrent !== null ? QUESTIONS[qCurrent] : null;
    const terms = foldGreek(qSearch).split(" ").filter(Boolean);
    const results = terms.length === 0 ? [] : QUESTIONS.map((q, i) => i).filter(i => {
      const hay = foldGreek(QUESTIONS[i].q + " " + QUESTIONS[i].a);
      return terms.every(t => hay.includes(t));
    });
    const cardBlock = (
      <>
        <div style={s.qCard}>
          {cur ? (
            <>
              <div style={s.qCat}>{cur.c}{cur.x && <span style={s.extraPill}>➕ Εκτός PDF</span>}</div>
              <div style={s.qText}>{cur.q}</div>
            </>
          ) : (
            <div style={{color:"#999", textAlign:"center", fontSize:14}}>Πάτησε «Τυχαία ερώτηση» ή ψάξε παραπάνω</div>
          )}
        </div>
        {cur && qShow && <div style={s.qAnswer}>{cur.a}</div>}
      </>
    );
    function nextQuestion() {
      let deck = qDeck.filter(i => pool.includes(i));
      if (deck.length === 0) {
        deck = shuffleArr(pool);
        if (deck.length > 1 && deck[0] === qCurrent) deck.push(deck.shift());
      }
      const [next, ...rest] = deck;
      setQCurrent(next); setQDeck(rest); setQShow(false);
      if (qAuto) speak(QUESTIONS[next].q);
    }
    function toggleCat(c) {
      setQCats(prev => prev.includes(c) ? prev.filter(x => x !== c) : [...prev, c]);
      setQDeck([]);
    }
    return (
      <div style={s.page}>
        <div style={s.header}><div style={s.headerInner}>
          <button style={s.back} onClick={() => setView(questionsReturn || "home")}>‹ Πίσω</button>
          <div style={{flex:1}}><div style={s.appTitle}>❓ Ερωτήσεις εξέτασης</div></div>
        </div></div>
        <div style={s.container}>
          <div style={{position:"relative"}}>
            <input style={{...s.input, paddingRight:42}} placeholder="🔍 Αναζήτηση σε όλες τις ερωτήσεις..." value={qSearch} onChange={e => setQSearch(e.target.value)}/>
            {qSearch && <button style={s.qClearBtn} onClick={() => setQSearch("")} aria-label="Καθαρισμός αναζήτησης">✕</button>}
          </div>

          {terms.length > 0 && cur && cardBlock}

          {terms.length > 0 && (
            <div style={s.qResults}>
              <div style={{fontSize:11, color:"#888", padding:"6px 12px"}}>{results.length === 0 ? "Δεν βρέθηκαν αποτελέσματα" : `${results.length} αποτελέσματα`}</div>
              {results.slice(0, 30).map(i => (
                <div key={i} style={i === qCurrent ? s.qResultRowActive : s.qResultRow} onClick={() => { setQCurrent(i); setQShow(true); if (document.activeElement) document.activeElement.blur(); }}>
                  <div style={{fontSize:11, color:"#888"}}>{QUESTIONS[i].c}{QUESTIONS[i].x ? " • ➕ Εκτός PDF" : ""}</div>
                  <div style={{fontSize:14, color:"#1a237e", fontWeight:600}}>{QUESTIONS[i].q}</div>
                </div>
              ))}
              {results.length > 30 && <div style={{fontSize:11, color:"#888", padding:"8px 12px"}}>Εμφανίζονται τα πρώτα 30 — στένεψε την αναζήτηση.</div>}
            </div>
          )}

          <button style={{...s.manageBtn, textAlign:"left", display:"flex", justifyContent:"space-between", padding:"10px 14px"}} onClick={() => setQShowCats(v => !v)}>
            <span>{`🗂️ Κατηγορίες: ${qCats.length === 0 ? "Όλες" : qCats.length + " επιλεγμένες"}`}</span>
            <span>{qShowCats ? "▴" : "▾"}</span>
          </button>
          {qShowCats && (
            <div>
              <div style={s.checkGrid}>
                {QUESTION_CATS.map(c => (
                  <button key={c} style={qCats.includes(c) ? s.checkActive : s.checkInactive} onClick={() => toggleCat(c)}>
                    {`${c} (${QUESTIONS.filter(q => q.c === c).length})`}
                  </button>
                ))}
              </div>
              {qCats.length > 0 && <button style={{...s.skipBtn, marginTop:8}} onClick={() => { setQCats([]); setQDeck([]); }}>Καθαρισμός επιλογής (όλες)</button>}
            </div>
          )}

          {!(terms.length > 0 && cur) && cardBlock}

          <button style={{...s.btnPrimary, marginTop:0, padding:"14px", fontSize:16}} onClick={nextQuestion}>🎲 Τυχαία ερώτηση</button>

          {cur && (
            <div style={{display:"flex", gap:10}}>
              <button style={{...s.manageBtn, flex:1, width:"auto"}} onClick={() => setQShow(v => !v)}>{qShow ? "🙈 Κρύψε απάντηση" : "👁️ Δείξε απάντηση"}</button>
              <button style={{...s.manageBtn, flex:1, width:"auto"}} onClick={() => speak(qShow ? cur.a : cur.q)}>{qShow ? "🗣️ Εκφώνηση απάντησης" : "🗣️ Εκφώνηση ερώτησης"}</button>
            </div>
          )}

          <button style={{...(qAuto ? s.modeActive : s.modeInactive), flex:"none", fontSize:13, padding:"10px"}} onClick={() => setQAuto(v => !v)}>
            {qAuto ? "🗣️ Αυτόματη εκφώνηση ερώτησης: ΝΑΙ" : "🗣️ Αυτόματη εκφώνηση ερώτησης: ΟΧΙ"}
          </button>

          {cur && <div style={{fontSize:12, color:"#888", textAlign:"center"}}>{`${remaining} ακόμα πριν ξαναρχίσουν οι ερωτήσεις (${pool.length} στο σύνολο)`}</div>}
        </div>
      </div>
    );
  }

  if (view === "unregistered") {
    const list = getUnregistered(schedule);
    return (
      <div style={s.page}>
        <div style={s.header}><div style={s.headerInner}>
          <button style={s.back} onClick={() => setView("schedule")}>‹ Πίσω</button>
          <div style={{flex:1}}><div style={s.appTitle}>⏳ Μη καταχωρημένα</div></div>
          <StatusBadge />
        </div></div>
        <div style={s.container}>
          <div style={{fontSize:12, color:"#888"}}>Ραντεβού που έχουν περάσει και δεν έχουν καταχωρηθεί ως μάθημα. Με το «Παράλειψη» αφαιρούνται από τη λίστα χωρίς να επηρεαστεί η αμοιβή.</div>
          {list.length === 0 && (
            <div style={s.empty}><div style={{fontSize:36}}>✅</div><div style={s.emptyText}>Όλα τα ραντεβού έχουν καταχωρηθεί</div></div>
          )}
          {list.map(e => {
            const stuFull = students.find(x => String(x.id) === String(e.studentId));
            return (
              <div key={e.id} style={s.lessonCard}>
                <div style={{display:"flex", justifyContent:"space-between", alignItems:"center", gap:8}}>
                  <span style={s.pendingDateLink} onClick={() => openScheduleDate(e.date)}>{formatDate(e.date)} • {e.time}</span>
                  <span style={{fontSize:12, color:"#aaa", whiteSpace:"nowrap"}}>{(e.duration != null ? e.duration : 90) + "'"}</span>
                </div>
                <div style={{display:"flex", alignItems:"center", flexWrap:"wrap", gap:4}}>
                  <span>👤</span>
                  <span style={{fontWeight:600, color: stuFull ? "#1a237e" : "#999"}}>{e.studentName}</span>
                  {stuFull && <StudentBadges st={stuFull}/>}
                </div>
                {e.notes && <div style={s.lessonNotes}>{highlightMoney(e.notes)}</div>}
                {stuFull ? (
                  <button style={s.convertBtn} onClick={() => convertScheduleToLesson(e, "unregistered")}>✓ Καταχώρηση ως μάθημα</button>
                ) : (
                  <div style={{fontSize:12, color:"#e65100"}}>⚠ Χωρίς αντιστοίχιση μαθητή — πάτησε την ημερομηνία για να ανοίξεις την ημέρα και να τον ορίσεις (✏️)</div>
                )}
                <button style={s.skipBtn} onClick={() => setConfirmDialog({
                  message: "Να αφαιρεθεί από τη λίστα (δεν θα καταχωρηθεί ως μάθημα);",
                  confirmLabel: "Παράλειψη",
                  cancelLabel: "Άκυρο",
                  onConfirm: () => updateSchedule(schedule.map(x => x.id === e.id ? { ...x, skipped: true } : x))
                })}>🚫 Παράλειψη</button>
              </div>
            );
          })}
        </div>
      </div>
    );
  }

  if (view === "income") {
    const monthEntries = schedule.filter(e => monthStrOf(e.date) === incomeMonth);
    const feeTotal = monthEntries.reduce((sum, e) => sum + lessonFee(e), 0);
    const pendingEntries = monthEntries.filter(e => hasMoney(e.notes) && !e.paid).sort((a,b) => a.date.localeCompare(b.date));
    const pendingTotal = pendingEntries.reduce((sum, e) => sum + sumMoney(e.notes), 0);
    const isCurrentMonth = incomeMonth === monthStrOf(today());

    // Group entries with fee>0 by day, for the earnings ledger
    const byDay = {};
    monthEntries.forEach(e => {
      const fee = lessonFee(e);
      if (fee > 0) (byDay[e.date] = byDay[e.date] || []).push({ ...e, fee });
    });
    const days = Object.keys(byDay).sort().reverse();

    return (
      <div style={s.page}>
        <div style={s.header}><div style={s.headerInner}>
          <button style={s.back} onClick={() => setView("schedule")}>‹ Πίσω</button>
          <div style={{flex:1}}><div style={s.appTitle}>📊 Έσοδα</div></div>
        </div></div>
        <div style={s.container}>
          <div style={s.dayNav}>
            <button style={s.dayNavBtn} onClick={() => setIncomeMonth(shiftMonthStr(incomeMonth, -1))}>‹</button>
            <div style={{flex:1, display:"flex", flexDirection:"column", alignItems:"center", justifyContent:"center", padding:"0 6px", minWidth:0, gap:3}}>
              <div style={s.dayNavDate}>{formatMonth(incomeMonth)}</div>
              {isCurrentMonth && <span style={s.todayTag}>Τρέχων μήνας</span>}
            </div>
            <button style={s.dayNavBtn} onClick={() => setIncomeMonth(shiftMonthStr(incomeMonth, 1))}>›</button>
          </div>
          {!isCurrentMonth && (
            <button style={s.todayBtn} onClick={() => setIncomeMonth(monthStrOf(today()))}>Επιστροφή στον τρέχοντα μήνα</button>
          )}

          <div style={s.incomeTotalCard}>
            <div style={s.incomeTotalLbl}>Σύνολο αμοιβής μήνα</div>
            <div style={s.incomeTotalNum}>{formatEuro(feeTotal)}</div>
          </div>

          {pendingTotal > 0 && (
            <div style={s.incomePendingCard}>
              <div>
                <div style={s.incomePendingLbl}>⚠ Εκκρεμείς εισπράξεις για τη σχολή</div>
                <div style={s.incomePendingNum}>{formatEuro(pendingTotal)}</div>
              </div>
            </div>
          )}
          {pendingEntries.map(e => (
            <div key={e.id} style={s.pendingRow}>
              <span>
                <span style={s.pendingDateLink} onClick={() => openScheduleDate(e.date)}>{formatDate(e.date)} • {e.time}</span>
                {" — "}
                <span style={s.pendingNameLink} onClick={() => openStudentFromSchedule(e.studentId)}>{e.studentName}</span>{(() => { const ps = students.find(x => String(x.id) === String(e.studentId)); return ps && ps.examDate ? <ExamBadge date={ps.examDate}/> : null; })()}
              </span>
              <span style={{fontWeight:800, color:"#e65100"}}>{formatEuro(sumMoney(e.notes))}</span>
            </div>
          ))}

          <div style={{fontSize:12, fontWeight:700, color:"#888", marginTop:6}}>Αναλυτικά ανά ημέρα</div>

          {days.length === 0 && (
            <div style={s.empty}><div style={{fontSize:36}}>📊</div><div style={s.emptyText}>Δεν υπάρχουν μαθήματα αυτόν τον μήνα</div></div>
          )}

          {days.map(d => {
            const dayTotal = byDay[d].reduce((sum, e) => sum + e.fee, 0);
            return (
              <div key={d} style={s.lessonCard}>
                <div style={{display:"flex", justifyContent:"space-between", alignItems:"center", marginBottom:6}}>
                  <div style={s.lessonDate}>{formatDate(d)}</div>
                  <div style={{color:"#2e7d32", fontWeight:800, fontSize:15}}>{formatEuro(dayTotal)}</div>
                </div>
                {byDay[d].map(e => (
                  <div key={e.id} style={{display:"flex", justifyContent:"space-between", fontSize:13, color:"#666", padding:"3px 0"}}>
                    <span>{e.time} — {e.studentName}</span>
                    <span style={{fontWeight:700, color:"#2e7d32"}}>{formatEuro(e.fee)}</span>
                  </div>
                ))}
              </div>
            );
          })}
        </div>
      </div>
    );
  }

  if (view === "settings") return (
    <div style={s.page}>
      <div style={s.header}><div style={s.headerInner}><button style={s.back} onClick={() => setView("home")}>‹ Πίσω</button><div style={s.appTitle}>Ρυθμίσεις Λιστών</div></div></div>
      <div style={s.container}>
        <div style={s.formCard}>
          <div style={{...s.sectionTitle, marginBottom:6}}>💰 Υπενθύμιση πληρωμής</div>
          <div style={{fontSize:12, color:"#888", marginBottom:10, lineHeight:1.5}}>Παίζει στο τέλος κάθε σημερινού μαθήματος που έχει απλήρωτο ποσό σε €, όσο η εφαρμογή είναι ανοιχτή.</div>
          <div style={{fontSize:13, color:"#1a237e", fontWeight:600, marginBottom:8}}>
            Ήχος: {customSound ? `🎵 ${customSound.name}` : "🛎️ Ταμειακή μηχανή (προεπιλογή)"}
          </div>
          <div style={{display:"flex", flexDirection:"column", gap:8}}>
            <button style={s.progressBtn} onClick={playPaymentSound}>🔊 Δοκιμή ήχου</button>
            <label style={{...s.manageBtn, display:"block", textAlign:"center", boxSizing:"border-box", cursor:"pointer"}}>
              📂 Ανέβασμα δικού μου ήχου
              <input type="file" accept="audio/*" style={{display:"none"}} onChange={onSoundFile}/>
            </label>
            {customSound && (
              <button style={s.skipBtn} onClick={() => setConfirmDialog({
                message: "Να επανέλθει ο ήχος ταμειακής μηχανής;",
                confirmLabel: "Επαναφορά",
                cancelLabel: "Άκυρο",
                onConfirm: resetSound
              })}>↩️ Επαναφορά ήχου ταμειακής</button>
            )}
          </div>
          <div style={{fontSize:11, color:"#888", marginTop:8}}>Αρχείο ήχου (mp3, m4a, wav, ogg) έως {Math.round(MAX_SOUND_BYTES / 1024)} KB. Παίζει το πολύ 15 δευτερόλεπτα.</div>
          {soundMsg && <div style={{fontSize:12, fontWeight:600, marginTop:6, color: soundMsg.startsWith("⚠") ? "#c62828" : "#2e7d32"}}>{soundMsg}</div>}
        </div>
        <div style={s.formCard}>
          <div style={{...s.sectionTitle, marginBottom:8}}>📱 Υπεύθυνη Εξετάσεων (SMS)</div>
          <label style={s.label}>Τηλέφωνο (με κωδικό χώρας, π.χ. +30697...)</label>
          <input style={s.input} placeholder="+30xxxxxxxxxx" value={managerPhone}
            onChange={e => setManagerPhone(e.target.value)}
            onBlur={() => updateManagerPhone(managerPhone.trim())}/>
          <div style={{fontSize:11, color:"#888", marginTop:6}}>Χρησιμοποιείται για την αποστολή επιπλέον μαθημάτων στην καρτέλα κάθε μαθητή.</div>
        </div>
        <div style={s.formCard}>
          <div style={{display:"flex", justifyContent:"space-between", alignItems:"center", marginBottom:8}}>
            <div style={{...s.sectionTitle, marginBottom:0}}>🗺️ Διαδρομές</div>
            <button style={s.sortBtn} onClick={() => updateRoutes([...routes].sort((a,b) => a.name.localeCompare(b.name, 'el')))}>Α→Ω</button>
          </div>
          <EditableList items={routes} onUpdate={updateRoutes} linkOptions={exercises}/>
        </div>
        <div style={s.formCard}>
          <div style={{display:"flex", justifyContent:"space-between", alignItems:"center", marginBottom:8}}>
            <div style={{...s.sectionTitle, marginBottom:0}}>🏁 Δοκιμασίες</div>
            <button style={s.sortBtn} onClick={() => updateExercises([...exercises].sort((a,b) => a.name.localeCompare(b.name, 'el')))}>Α→Ω</button>
          </div>
          <EditableList items={exercises} onUpdate={updateExercises} withChecks/>
        </div>
      </div>
    </div>
  );

  return null;
}

function ProgressCheck({ student, exercises, routes }) {
  const [show, setShow] = useState(false);
  const type = student.type || "new";
  const reqKey = type === "retrain" ? "reqRetrain" : "reqNew";
  const reqEx = exercises.filter(it => it[reqKey]).map(it => it.name);
  const reqRt = routes.filter(it => it[reqKey]).map(it => it.name);
  const doneEx = new Set();
  const doneRt = new Set();
  student.lessons.forEach(l => {
    (l.exercises||[]).forEach(e => doneEx.add(e));
    (l.routes||[]).forEach(r => doneRt.add(r));
  });
  (student.otherRoutes||[]).forEach(r => doneRt.add(r));
  const missingEx = reqEx.filter(e => !doneEx.has(e));
  const missingRt = reqRt.filter(r => !doneRt.has(r));
  const hasReq = reqEx.length + reqRt.length > 0;
  const allDone = missingEx.length === 0 && missingRt.length === 0;

  return (
    <div>
      <button style={s.progressBtn} onClick={() => setShow(v => !v)}>
        📋 {show ? "Απόκρυψη ελέγχου προόδου" : "Έλεγχος υποχρεωτικών"}
      </button>
      {show && (
        <div style={s.progressBox}>
          {!hasReq && <div style={{fontSize:13,color:"#888"}}>Δεν έχουν οριστεί υποχρεωτικές δοκιμασίες/διαδρομές για αυτόν τον τύπο μαθητή. Όρισέ τες από τις Ρυθμίσεις ⚙️.</div>}
          {hasReq && allDone && <div style={{fontSize:14,color:"#2e7d32",fontWeight:700}}>✅ Ολοκλήρωσε όλες τις υποχρεωτικές δοκιμασίες και διαδρομές!</div>}
          {missingEx.length > 0 && (
            <div style={{marginBottom:8}}>
              <div style={{fontSize:11,fontWeight:600,color:"#c62828",textTransform:"uppercase",marginBottom:4}}>Υπολείπονται δοκιμασίες:</div>
              <div style={s.tags}>{missingEx.map(e => <span key={e} style={s.missTag}>{e}</span>)}</div>
            </div>
          )}
          {missingRt.length > 0 && (
            <div>
              <div style={{fontSize:11,fontWeight:600,color:"#c62828",textTransform:"uppercase",marginBottom:4}}>Υπολείπονται διαδρομές:</div>
              <div style={s.tags}>{missingRt.map(r => <span key={r} style={s.missTag}>{r}</span>)}</div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

// Past appointments (with duration > 0) not yet registered as lessons and not skipped
function getUnregistered(schedule) {
  const todayStr = today();
  const hhmm = new Date().toTimeString().slice(0, 5);
  return schedule
    .filter(e => !e.converted && !e.skipped
      && (e.duration != null ? e.duration : 90) > 0
      && (e.date < todayStr || (e.date === todayStr && (e.time || "00:00") <= hhmm)))
    .sort((a, b) => (b.date + (b.time || "")).localeCompare(a.date + (a.time || "")));
}

// Future lessons booked with the school secretariat: bulk-picked in a calendar, saved on close
const DOW_GR = ["Δε", "Τρ", "Τε", "Πε", "Πα", "Σα", "Κυ"];

function BookedLessons({ student, onChange }) {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState([]);
  const [viewMonth, setViewMonth] = useState(monthStrOf(today()));
  const all = student.bookedLessons || [];
  const todayStr = today();
  const upcomingDates = all.map(b => b.date).filter(d => d >= todayStr).sort();
  const exam = student.examDate;
  const beforeExam = exam ? upcomingDates.filter(d => d <= exam).length : 0;
  const examShort = exam ? `${Number(exam.split("-")[2])}/${Number(exam.split("-")[1])}` : "";
  const currentMonth = monthStrOf(todayStr);

  function openCalendar() {
    setDraft(upcomingDates);
    setViewMonth(currentMonth);
    setOpen(true);
  }

  function closeAndSave() {
    const sortedDraft = [...draft].sort();
    const changed = sortedDraft.length !== upcomingDates.length || sortedDraft.some((d, i) => d !== upcomingDates[i]);
    if (changed) {
      const list = sortedDraft.map((d, i) => {
        const existing = all.find(b => b.date === d);
        return existing ? { id: existing.id, date: d } : { id: Date.now() + i, date: d };
      });
      onChange(list);
    }
    setOpen(false);
  }

  function toggleDay(d) {
    setDraft(prev => prev.includes(d) ? prev.filter(x => x !== d) : [...prev, d]);
  }

  const [vy, vm] = viewMonth.split("-").map(Number);
  const daysInMonth = new Date(Date.UTC(vy, vm, 0)).getUTCDate();
  const offset = (weekdayOfDateStr(viewMonth + "-01") + 6) % 7; // Monday-first
  const cells = [];
  for (let i = 0; i < offset; i++) cells.push(null);
  for (let d = 1; d <= daysInMonth; d++) cells.push(viewMonth + "-" + String(d).padStart(2, "0"));

  return (
    <div style={{marginTop:14, paddingTop:12, borderTop:"1px solid #f0f0f0"}}>
      <label style={{...s.label, marginTop:0}}>📋 Κλεισμένα μαθήματα (γραμματεία)</label>
      <div style={{fontSize:12, color:"#888", marginBottom:8}}>
        {upcomingDates.length === 0 ? "Δεν υπάρχουν μελλοντικά κλεισμένα μαθήματα" : `${upcomingDates.length} μελλοντικά μαθήματα`}
        {exam && upcomingDates.length > 0 ? ` • ${beforeExam} έως την εξέταση (${examShort})` : ""}
        {!exam && upcomingDates.length > 0 ? " • όρισε ημερομηνία εξέτασης για να δεις πόσα προηγούνται" : ""}
      </div>
      <button style={s.progressBtn} onClick={openCalendar}>📅 Άνοιγμα ημερολογίου</button>

      {open && (
        <div style={s.overlay}>
          <div style={s.calBox}>
            <div style={{display:"flex", justifyContent:"space-between", alignItems:"center", marginBottom:8}}>
              <div style={{fontWeight:700, color:"#1a237e", fontSize:15}}>Κλεισμένα μαθήματα</div>
              <button style={s.removeBtn} onClick={closeAndSave}>✕ Κλείσιμο</button>
            </div>
            <div style={s.dayNav}>
              <button style={{...s.dayNavBtn, opacity: viewMonth <= currentMonth ? 0.35 : 1}} disabled={viewMonth <= currentMonth} onClick={() => setViewMonth(shiftMonthStr(viewMonth, -1))}>‹</button>
              <div style={{flex:1, textAlign:"center", fontWeight:700, color:"#1a237e", fontSize:15}}>{formatMonth(viewMonth)}</div>
              <button style={s.dayNavBtn} onClick={() => setViewMonth(shiftMonthStr(viewMonth, 1))}>›</button>
            </div>
            <div style={s.calGrid}>
              {DOW_GR.map(w => <div key={w} style={s.calDow}>{w}</div>)}
              {cells.map((d, i) => {
                if (!d) return <div key={"e" + i}/>;
                const isPast = d < todayStr;
                const isSel = draft.includes(d);
                const isExam = exam === d;
                const isAfter = isSel && exam && d > exam;
                let st = s.calDay;
                if (isPast) st = { ...s.calDay, ...s.calDayPast };
                else if (isAfter) st = { ...s.calDay, ...s.calDayAfter };
                else if (isSel) st = { ...s.calDay, ...s.calDaySel };
                else if (isExam) st = { ...s.calDay, ...s.calDayExam };
                if (d === todayStr && !isSel) st = { ...st, ...s.calDayToday };
                return (
                  <div key={d} style={st} onClick={() => { if (!isPast) toggleDay(d); }}>
                    {Number(d.slice(8))}{isExam ? "🎓" : ""}
                  </div>
                );
              })}
            </div>
            <div style={{fontSize:11, color:"#888", marginTop:10, lineHeight:1.5}}>
              Πάτησε τις ημέρες για επιλογή / αποεπιλογή. Αποθηκεύονται όταν κλείσεις το ημερολόγιο.
              {exam ? " 🎓 = ημέρα εξέτασης, κόκκινες = κλεισμένες μετά την εξέταση." : ""}
            </div>
            <div style={{fontSize:12, fontWeight:700, color:"#1a237e", marginTop:6}}>Επιλεγμένες: {draft.length}</div>
          </div>
        </div>
      )}
    </div>
  );
}

// Exam date pill: purple normally, red when within 7 days, grey when past
function ExamBadge({ date }) {
  if (!date) return null;
  const [, m, d] = date.split("-").map(Number);
  const diff = -daysAgo(date);
  const short = `${d}/${m}`;
  let text = `🎓 Εξέταση ${short}`;
  let style = s.examBadge;
  if (diff < 0) { style = s.examBadgePast; text = `🎓 ${short}`; }
  else if (diff === 0) { style = s.examBadgeSoon; text = "🎓 Εξέταση σήμερα"; }
  else if (diff === 1) { style = s.examBadgeSoon; text = "🎓 Εξέταση αύριο"; }
  else if (diff <= 7) { style = s.examBadgeSoon; text = `🎓 Εξέταση ${short} (σε ${diff} μ.)`; }
  return <span style={style}>{text}</span>;
}

// Result of an exam simulation: counts and list of errors
function computeSim(exercises, results) {
  let ok = 0, fail = 0, total = 0;
  const failures = [];
  exercises.forEach(ex => {
    const exRes = (results && results[ex.name]) || {};
    (ex.checks || []).forEach(c => {
      total++;
      const v = exRes[c.name];
      if (v === "ok") ok++;
      else if (v === "fail") {
        fail++;
        failures.push({ exercise: ex.name, check: c.name });
      }
    });
  });
  return { total, ok, fail, unanswered: total - ok - fail, failures };
}

function SimSummary({ sum }) {
  if (!sum) return null;
  return (
    <div style={{marginTop:8}}>
      <div style={{fontSize:14, fontWeight:700, margin:"6px 2px"}}>
        <span style={{color:"#2e7d32"}}>✓ {sum.ok}</span>
        <span style={{color:"#999"}}> • </span>
        <span style={{color:"#c62828"}}>✗ {sum.fail}</span>
        {sum.unanswered > 0 && <span style={{color:"#999"}}> • αναπάντητοι {sum.unanswered}</span>}
      </div>
      {sum.failures.map((f, i) => <div key={i} style={s.simFailureRow}><span style={{color:"#c62828", fontWeight:700}}>✗</span> {f.exercise} — {f.check}</div>)}
    </div>
  );
}

// Settings: define the sub-checks of one exercise (add, rename, delete, drag to reorder)
function ChecksEditor({ checks, onChange }) {
  const [newCheck, setNewCheck] = useState("");
  const [editingK, setEditingK] = useState(null);
  const [editingVal, setEditingVal] = useState("");
  const [dragK, setDragK] = useState(null);
  const [overK, setOverK] = useState(null);

  function add() {
    const n = newCheck.trim();
    if (!n || checks.some(c => c.name === n)) return;
    onChange([...checks, { name: n }]);
    setNewCheck("");
  }
  function saveEdit(k) {
    const n = editingVal.trim();
    if (!n || checks.some((c, i) => i !== k && c.name === n)) return;
    onChange(checks.map((c, i) => i === k ? { ...c, name: n } : c));
    setEditingK(null);
  }
  function moveCheck(from, to) {
    if (from === null || to === null || from === to) return;
    const next = [...checks];
    const [moved] = next.splice(from, 1);
    next.splice(to, 0, moved);
    onChange(next);
  }
  function handleTouchMove(e) {
    if (dragK === null) return;
    const t = e.touches[0];
    const el = document.elementFromPoint(t.clientX, t.clientY);
    const row = el && el.closest('[data-check-idx]');
    if (row) {
      const idx = parseInt(row.getAttribute('data-check-idx'));
      if (idx !== overK) setOverK(idx);
    }
  }
  function handleTouchEnd() {
    if (dragK !== null && overK !== null) moveCheck(dragK, overK);
    setDragK(null); setOverK(null);
  }

  return (
    <div style={s.checksBox}>
      {checks.length === 0 && <div style={{fontSize:12, color:"#888", marginBottom:6}}>Χωρίς έλεγχους η δοκιμασία δεν μπαίνει στην προσομοίωση.</div>}
      {checks.map((c, k) => (
        <div key={c.name} data-check-idx={k}
          style={{...s.checkEditRow, borderRadius:6, background: overK === k && dragK !== null ? "#e8eaf6" : "transparent", opacity: dragK === k ? 0.4 : 1}}
          onDragOver={e => { e.preventDefault(); e.stopPropagation(); if (overK !== k) setOverK(k); }}
          onDrop={e => { e.preventDefault(); e.stopPropagation(); moveCheck(dragK, k); setDragK(null); setOverK(null); }}
        >
          <span draggable
            onDragStart={() => setDragK(k)}
            onDragEnd={() => { setDragK(null); setOverK(null); }}
            onTouchStart={() => setDragK(k)}
            onTouchMove={handleTouchMove}
            onTouchEnd={handleTouchEnd}
            style={{...s.dragHandle, padding:"0 6px 0 0", fontSize:18}}
            title="Σύρε για αλλαγή σειράς"
          >≡</span>
          {editingK === k
            ? <input autoFocus style={{...s.input, flex:1, padding:"5px 8px", fontSize:13}} value={editingVal}
                onChange={e => setEditingVal(e.target.value)}
                onKeyDown={e => { if (e.key === "Enter") saveEdit(k); if (e.key === "Escape") setEditingK(null); }}/>
            : <span style={{flex:1, fontSize:13}}>{c.name}</span>}
          {editingK === k
            ? <button style={s.saveSmallBtn} onClick={() => saveEdit(k)}>✓</button>
            : <button style={s.editSmallBtn} onClick={() => { setEditingK(k); setEditingVal(c.name); }}>✏️</button>}
          <button style={s.removeBtn} onClick={() => { onChange(checks.filter((_, i) => i !== k)); if (editingK === k) setEditingK(null); }}>✕</button>
        </div>
      ))}
      <div style={s.addRow}>
        <input style={{...s.input, flex:1, padding:"6px 8px", fontSize:13}} placeholder="Νέος έλεγχος..." value={newCheck}
          onChange={e => setNewCheck(e.target.value)} onKeyDown={e => { if (e.key === "Enter") add(); }}/>
        <button style={s.addBtn} onClick={add}>+</button>
      </div>
    </div>
  );
}

// Lesson form: go through exercises that have checks, mark each ✓ / ✗
function SimulationEditor({ exercises, results, onChange }) {
  const [openEx, setOpenEx] = useState(null);
  const simExercises = exercises.filter(e => (e.checks || []).length > 0);
  if (simExercises.length === 0) {
    return <div style={{fontSize:12, color:"#e65100", marginTop:8}}>Δεν έχουν οριστεί έλεγχοι. Πρόσθεσέ τους στις Ρυθμίσεις (⚙️) → Δοκιμασίες → «✅ Έλεγχοι εξέτασης».</div>;
  }
  function setCheck(exName, checkName, value) {
    const exRes = { ...(results[exName] || {}) };
    if (exRes[checkName] === value) delete exRes[checkName]; else exRes[checkName] = value;
    onChange({ ...results, [exName]: exRes });
  }
  const sum = computeSim(exercises, results);
  return (
    <div style={{marginTop:8}}>
      {simExercises.map(ex => {
        const exRes = results[ex.name] || {};
        const answered = ex.checks.filter(c => exRes[c.name]).length;
        const failN = ex.checks.filter(c => exRes[c.name] === "fail").length;
        const isOpen = openEx === ex.name;
        return (
          <div key={ex.name} style={s.simEx}>
            <div style={s.simExHead} onClick={() => setOpenEx(isOpen ? null : ex.name)}>
              <span style={{fontWeight:700, flex:1}}>{ex.name}</span>
              {failN > 0 && <span style={{color:"#c62828", fontWeight:700, fontSize:12}}>✗{failN}</span>}
              <span style={s.simCount}>{answered}/{ex.checks.length}</span>
              <span>{isOpen ? "▴" : "▾"}</span>
            </div>
            {isOpen && ex.checks.map(c => (
              <div key={c.name} style={s.simCheckRow}>
                <span style={{flex:1}}>{c.name}</span>
                <button style={exRes[c.name] === "ok" ? s.simOkOn : s.simBtnOff} onClick={() => setCheck(ex.name, c.name, "ok")}>✓</button>
                <button style={exRes[c.name] === "fail" ? s.simFailOn : s.simBtnOff} onClick={() => setCheck(ex.name, c.name, "fail")}>✗</button>
              </div>
            ))}
          </div>
        );
      })}
      <SimSummary sum={sum}/>
    </div>
  );
}

// Pills shown next to a student's name (retrain / automatic / completed)
function StudentBadges({ st }) {
  return (
    <>
      {st.type === "retrain" && <span style={s.typeBadge}>🔄 Μετεκπ.</span>}
      {st.automatic && <span style={s.autoBadge}>⚙️ Αυτόματο</span>}
      {st.completed && <span style={s.completedBadge}>✅ Ολοκληρωμένος</span>}
      {st.examDate && <ExamBadge date={st.examDate}/>}
    </>
  );
}

// Custom student selector (native <select> cannot show styled pills)
function StudentPicker({ students, value, onChange, placeholder, extraOptions }) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");
  const fold = (t) => (t || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
  const selected = students.find(x => String(x.id) === String(value));
  const extraSel = !selected ? (extraOptions || []).find(o => o.value === (value || "")) : null;
  const query = fold(q);
  const list = students
    .filter(x => !query || fold(x.name).includes(query))
    .sort((a, b) => (a.completed ? 1 : 0) - (b.completed ? 1 : 0) || a.name.localeCompare(b.name, 'el'));

  function pick(v) { onChange(v); setOpen(false); setQ(""); }

  return (
    <div>
      <button type="button" style={s.pickerBtn} onClick={() => setOpen(o => !o)}>
        <span style={{flex:1, minWidth:0, display:"flex", alignItems:"center", flexWrap:"wrap", gap:4}}>
          {selected ? (<><span style={{fontWeight:600}}>{selected.name}</span><StudentBadges st={selected}/></>)
            : extraSel ? <span>{extraSel.label}</span>
            : <span style={{color:"#999"}}>{placeholder || "— Επίλεξε μαθητή —"}</span>}
        </span>
        <span style={{color:"#888"}}>{open ? "▴" : "▾"}</span>
      </button>
      {open && (
        <div style={s.pickerPanel}>
          <input style={s.pickerSearch} placeholder="🔍 Αναζήτηση..." value={q} onChange={e => setQ(e.target.value)}/>
          <div style={s.pickerList}>
            {!query && (extraOptions || []).map(o => (
              <div key={"extra-" + o.value} style={(!selected && (value || "") === o.value) ? s.pickerRowActive : s.pickerRow} onClick={() => pick(o.value)}>
                <span style={{color:"#555"}}>{o.label}</span>
              </div>
            ))}
            {list.map(x => (
              <div key={x.id} style={String(x.id) === String(value) ? s.pickerRowActive : s.pickerRow} onClick={() => pick(String(x.id))}>
                <span style={{fontWeight:600}}>{x.name}</span><StudentBadges st={x}/>
              </div>
            ))}
            {list.length === 0 && <div style={{padding:"12px", fontSize:13, color:"#999"}}>Δεν βρέθηκε μαθητής</div>}
          </div>
        </div>
      )}
    </div>
  );
}

function NotesToggle({ notes }) {
  const [show, setShow] = useState(false);
  return (
    <div>
      <button style={s.notesToggleBtn} onClick={() => setShow(v => !v)}>
        🔒 {show ? "Απόκρυψη σημειώσεων" : "Εμφάνιση σημειώσεων"}
      </button>
      {show && <div style={{marginTop:6}}>
        <div style={{fontSize:11,fontWeight:600,color:"#888",textTransform:"uppercase",marginBottom:3}}>ΣΗΜΕΙΩΣΕΙΣ:</div>
        <div style={s.studentNotes}>{notes}</div>
      </div>}
    </div>
  );
}

function EditableList({ items, onUpdate, linkOptions, withChecks }) {
  const [editingIdx, setEditingIdx] = useState(null);
  const [editingVal, setEditingVal] = useState("");
  const [newItem, setNewItem] = useState("");
  const [pendingRemove, setPendingRemove] = useState(null);
  const [dragIdx, setDragIdx] = useState(null);
  const [overIdx, setOverIdx] = useState(null);
  const [linkOpenIdx, setLinkOpenIdx] = useState(null);
  const [checksOpenIdx, setChecksOpenIdx] = useState(null);
  function startEdit(i) { setEditingIdx(i); setEditingVal(items[i].name); }
  function saveEdit(i) { if (!editingVal.trim()) return; const next=[...items]; next[i]={...next[i], name:editingVal.trim()}; onUpdate(next); setEditingIdx(null); }
  function remove(i) { onUpdate(items.filter((_,idx)=>idx!==i)); if(editingIdx===i) setEditingIdx(null); setPendingRemove(null); }
  function addItem() { if(!newItem.trim()) return; onUpdate([...items, {name:newItem.trim(), reqNew:false, reqRetrain:false, defaultExercises:[], checks:[]}]); setNewItem(""); }
  function toggleReq(i, key) { const next=[...items]; next[i]={...next[i], [key]:!next[i][key]}; onUpdate(next); }
  function updateChecks(i, checks) { const next = [...items]; next[i] = { ...next[i], checks }; onUpdate(next); }
  function toggleDefaultExercise(i, exName) {
    const next = [...items];
    const cur = next[i].defaultExercises || [];
    next[i] = { ...next[i], defaultExercises: cur.includes(exName) ? cur.filter(n => n !== exName) : [...cur, exName] };
    onUpdate(next);
  }

  function moveItem(from, to) {
    if (from === null || to === null || from === to) return;
    const next = [...items];
    const [moved] = next.splice(from, 1);
    next.splice(to, 0, moved);
    onUpdate(next);
  }

  function handleTouchMove(e) {
    if (dragIdx === null) return;
    const touch = e.touches[0];
    const el = document.elementFromPoint(touch.clientX, touch.clientY);
    if (el) {
      const row = el.closest('[data-row-idx]');
      if (row) {
        const idx = parseInt(row.getAttribute('data-row-idx'));
        if (idx !== overIdx) setOverIdx(idx);
      }
    }
  }
  function handleTouchEnd() {
    if (dragIdx !== null && overIdx !== null) moveItem(dragIdx, overIdx);
    setDragIdx(null); setOverIdx(null);
  }

  return (
    <div>
      {pendingRemove !== null && (
        <div style={s.overlay}>
          <div style={s.dialog}>
            <div style={s.dialogIcon}>⚠️</div>
            <div style={s.dialogMsg}>Να διαγραφεί οριστικά το "{items[pendingRemove].name}";</div>
            <div style={s.dialogBtns}>
              <button style={s.dialogCancel} onClick={() => setPendingRemove(null)}>Ακύρωση</button>
              <button style={s.dialogConfirm} onClick={() => remove(pendingRemove)}>Διαγραφή</button>
            </div>
          </div>
        </div>
      )}
      <div style={{fontSize:11,color:"#888",marginBottom:6}}>Τικ 🆕 = υποχρεωτικό για Νέο μαθητή, 🔄 = για Μετεκπαίδευση{linkOptions ? " • 🔗 = προεπιλεγμένες δοκιμασίες για τη διαδρομή" : ""}</div>
      {items.map((item,i) => (
        <div key={i} data-row-idx={i}
          style={{...s.listRowCol,
            background: overIdx===i && dragIdx!==null ? "#e8eaf6" : "transparent",
            opacity: dragIdx===i ? 0.4 : 1,
            borderTop: overIdx===i && dragIdx!==null && dragIdx>i ? "2px solid #3949ab" : "1px solid transparent",
            borderBottom: overIdx===i && dragIdx!==null && dragIdx<i ? "2px solid #3949ab" : "1px solid #f0f0f0"}}
          onDragOver={(e)=>{e.preventDefault(); if(overIdx!==i) setOverIdx(i);}}
          onDrop={(e)=>{e.preventDefault(); moveItem(dragIdx, i); setDragIdx(null); setOverIdx(null);}}
        >
          <div style={{display:"flex", alignItems:"center", width:"100%"}}>
            <span
              draggable
              onDragStart={()=>setDragIdx(i)}
              onDragEnd={()=>{setDragIdx(null); setOverIdx(null);}}
              onTouchStart={()=>setDragIdx(i)}
              onTouchMove={handleTouchMove}
              onTouchEnd={handleTouchEnd}
              style={s.dragHandle}
              title="Σύρε για αλλαγή σειράς"
            >≡</span>
            {editingIdx===i
              ? <input autoFocus style={{...s.input, flex:1, padding:"5px 8px", fontSize:13}} value={editingVal} onChange={e=>setEditingVal(e.target.value)} onKeyDown={e=>{if(e.key==="Enter")saveEdit(i);if(e.key==="Escape")setEditingIdx(null);}}/>
              : <span style={{...s.listItem, flex:1}}>{item.name}</span>}
            <div style={{display:"flex", gap:4, flexShrink:0}}>
              {editingIdx===i ? <button style={s.saveSmallBtn} onClick={()=>saveEdit(i)}>✓</button> : <button style={s.editSmallBtn} onClick={()=>startEdit(i)}>✏️</button>}
              <button style={s.removeBtn} onClick={()=>setPendingRemove(i)}>✕</button>
            </div>
          </div>
          <div style={{display:"flex", gap:6, marginLeft:34, marginTop:4}}>
            <button style={item.reqNew ? s.reqChipActive : s.reqChip} onClick={()=>toggleReq(i,"reqNew")}>🆕 Νέος</button>
            <button style={item.reqRetrain ? s.reqChipActive : s.reqChip} onClick={()=>toggleReq(i,"reqRetrain")}>🔄 Μετεκπ.</button>
          </div>
          {linkOptions && (
            <div style={{marginLeft:34, marginTop:6}}>
              <button style={s.linkToggleBtn} onClick={() => setLinkOpenIdx(linkOpenIdx === i ? null : i)}>
                🔗 Προεπιλεγμένες δοκιμασίες{item.defaultExercises && item.defaultExercises.length > 0 ? ` (${item.defaultExercises.length})` : ""}
              </button>
              {linkOpenIdx === i && (
                <div style={{display:"flex", flexWrap:"wrap", gap:5, marginTop:6}}>
                  {linkOptions.map(ex => (
                    <button key={ex.name}
                      style={(item.defaultExercises || []).includes(ex.name) ? s.linkChipActive : s.linkChip}
                      onClick={() => toggleDefaultExercise(i, ex.name)}
                    >{ex.name}</button>
                  ))}
                </div>
              )}
            </div>
          )}
          {withChecks && (
            <div style={{marginLeft:34, marginTop:6}}>
              <button style={s.linkToggleBtn} onClick={() => setChecksOpenIdx(checksOpenIdx === i ? null : i)}>
                ✅ Έλεγχοι εξέτασης{(item.checks || []).length > 0 ? ` (${item.checks.length})` : ""}
              </button>
              {checksOpenIdx === i && <ChecksEditor checks={item.checks || []} onChange={checks => updateChecks(i, checks)}/>}
            </div>
          )}
        </div>
      ))}
      <div style={s.addRow}>
        <input style={{...s.input, flex:1}} placeholder="Νέο στοιχείο..." value={newItem} onChange={e=>setNewItem(e.target.value)} onKeyDown={e=>{if(e.key==="Enter")addItem();}}/>
        <button style={s.addBtn} onClick={addItem}>+ Προσθήκη</button>
      </div>
    </div>
  );
}

// Normalize Latin lookalike capitals to Greek (SMS often mixes them)
// and strip accents/diacritics so "Νίκος" matches "ΝΙΚΟΣ"
function normalizeGreek(str) {
  const map = {"A":"Α","B":"Β","E":"Ε","Z":"Ζ","H":"Η","I":"Ι","K":"Κ","M":"Μ","N":"Ν","O":"Ο","P":"Ρ","T":"Τ","Y":"Υ","X":"Χ"};
  const noAccents = (str||"").normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  return noAccents.toUpperCase().split("").map(c => map[c] || c).join("");
}

// Convert ALL CAPS name to Title Case (Πρώτο κεφαλαίο)
function titleCaseGreek(str) {
  return (str||"").toLowerCase().split(" ").map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(" ");
}

const WEEKDAYS_GR = ["ΚΥΡΙΑΚΗ","ΔΕΥΤΕΡΑ","ΤΡΙΤΗ","ΤΕΤΑΡΤΗ","ΠΕΜΠΤΗ","ΠΑΡΑΣΚΕΥΗ","ΣΑΒΒΑΤΟ"];

// Timezone-safe date string arithmetic (avoids any local-timezone/DST edge cases)
function dateStrToUTCms(dateStr) {
  const [y, m, d] = dateStr.split("-").map(Number);
  return Date.UTC(y, m - 1, d);
}
function utcMsToDateStr(ms) {
  const nd = new Date(ms);
  return nd.getUTCFullYear() + "-" + String(nd.getUTCMonth() + 1).padStart(2, "0") + "-" + String(nd.getUTCDate()).padStart(2, "0");
}
function shiftDateStr(dateStr, deltaDays) {
  return utcMsToDateStr(dateStrToUTCms(dateStr) + deltaDays * 86400000);
}
// Instructor fee per teaching hour (45'): 7€ on weekdays/Sunday, 7,5€ on Saturday
const FEE_PER_HOUR = 7;
const FEE_PER_HOUR_SATURDAY = 7.5;
function lessonFee(e) {
  const mins = e.duration != null ? e.duration : 90;
  const rate = weekdayOfDateStr(e.date) === 6 ? FEE_PER_HOUR_SATURDAY : FEE_PER_HOUR;
  return (mins / 45) * rate;
}

function weekdayOfDateStr(dateStr) {
  return new Date(dateStrToUTCms(dateStr)).getUTCDay();
}

function nextDateForWeekday(weekdayIdx) {
  const base = today();
  for (let i = 0; i <= 7; i++) {
    const cand = shiftDateStr(base, i);
    if (weekdayOfDateStr(cand) === weekdayIdx) return cand;
  }
  return base;
}

function timeDiffMinutes(t1, t2) {
  const [h1, m1] = t1.split(":").map(Number);
  const [h2, m2] = t2.split(":").map(Number);
  return (h2 * 60 + m2) - (h1 * 60 + m1);
}

function parseSms(text) {
  const lines = text.split("\n").map(l => l.trim()).filter(l => l);
  let weekdayIdx = null;
  const entries = [];
  const timeRe = /^(\d{1,2})[:.](\d{2})(?:\s*[-–]\s*(\d{1,2})[:.](\d{2}))?\s+(.+)$/;

  for (const line of lines) {
    const norm = normalizeGreek(line);
    // Check for weekday line
    const wd = WEEKDAYS_GR.findIndex(w => norm.includes(w));
    if (wd !== -1 && !timeRe.test(line)) { weekdayIdx = wd; continue; }

    const m = line.match(timeRe);
    if (m) {
      const startTime = m[1].padStart(2,"0") + ":" + m[2];
      let duration = 90;
      if (m[3]) {
        const endTime = m[3].padStart(2,"0") + ":" + m[4];
        const diff = timeDiffMinutes(startTime, endTime);
        if (diff > 0) duration = diff;
      }
      const rest = m[5].trim();
      const parenIdx = rest.indexOf("(");
      let name, notes;
      if (parenIdx !== -1) {
        name = rest.slice(0, parenIdx).trim();
        notes = rest.slice(parenIdx).trim();
      } else {
        name = rest;
        notes = "";
      }
      entries.push({ time: startTime, duration, name, notes });
    } else if (entries.length > 0) {
      // Continuation line -> append to previous entry notes
      const prev = entries[entries.length - 1];
      prev.notes = (prev.notes ? prev.notes + " " : "") + line;
    }
  }
  return { weekdayIdx, entries };
}

const MONEY_RE = /(?:€\s?\d+(?:[.,]\d+)?|\d+(?:[.,]\d+)?\s?€)/g;

function hasMoney(text) {
  if (!text) return false;
  MONEY_RE.lastIndex = 0;
  return MONEY_RE.test(text);
}

// Splits text into an array of strings/spans, highlighting € amounts in bold red
function highlightMoney(text) {
  if (!text) return text;
  const parts = text.split(MONEY_RE);
  const matches = text.match(MONEY_RE) || [];
  const out = [];
  parts.forEach((part, i) => {
    if (part) out.push(part);
    if (matches[i]) out.push(<span key={"money"+i} style={{color:"#c62828", fontWeight:800}}>{matches[i]}</span>);
  });
  return out;
}

// Sums all € amounts found in a text (e.g. "50€ + 20€" -> 70)
function sumMoney(text) {
  if (!text) return 0;
  const matches = text.match(MONEY_RE) || [];
  return matches.reduce((sum, m) => {
    const num = parseFloat(m.replace(/[€\s]/g, "").replace(",", "."));
    return sum + (isNaN(num) ? 0 : num);
  }, 0);
}

const MONTHS_FULL = ["Ιανουάριος","Φεβρουάριος","Μάρτιος","Απρίλιος","Μάιος","Ιούνιος","Ιούλιος","Αύγουστος","Σεπτέμβριος","Οκτώβριος","Νοέμβριος","Δεκέμβριος"];

function monthStrOf(dateStr) { return dateStr.slice(0, 7); }
function shiftMonthStr(monthStr, delta) {
  let [y, m] = monthStr.split("-").map(Number);
  m += delta;
  while (m > 12) { m -= 12; y += 1; }
  while (m < 1) { m += 12; y -= 1; }
  return y + "-" + String(m).padStart(2, "0");
}
function formatMonth(monthStr) {
  const [y, m] = monthStr.split("-").map(Number);
  return `${MONTHS_FULL[m - 1]} ${y}`;
}

// Formats a number as Greek-style currency: "." for thousands, "," for decimals (omitted if .00)
function formatEuro(n) {
  const rounded = Math.round((n || 0) * 100) / 100;
  const neg = rounded < 0;
  const parts = Math.abs(rounded).toFixed(2).split(".");
  let intPart = parts[0].replace(/\B(?=(\d{3})+(?!\d))/g, ".");
  const decPart = parts[1];
  return (neg ? "-" : "") + intPart + (decPart !== "00" ? "," + decPart : "") + "€";
}

function addMinutesToTime(time, mins) {
  if (!time) return "";
  const [h, m] = time.split(":").map(Number);
  const total = h * 60 + m + (mins || 0);
  const nh = Math.floor((total % 1440) / 60);
  const nm = total % 60;
  return String(nh).padStart(2,"0") + ":" + String(nm).padStart(2,"0");
}

function formatDate(d) {
  const [y,m,day] = d.split("-");
  const months = ["Ιαν","Φεβ","Μαρ","Απρ","Μαΐ","Ιουν","Ιουλ","Αυγ","Σεπ","Οκτ","Νοε","Δεκ"];
  const days = ["Κυριακή","Δευτέρα","Τρίτη","Τετάρτη","Πέμπτη","Παρασκευή","Σάββατο"];
  const weekday = days[new Date(parseInt(y), parseInt(m)-1, parseInt(day)).getDay()];
  return `${weekday}, ${day} ${months[parseInt(m)-1]} ${y}`;
}

const s = {
  page:{fontFamily:"'Segoe UI',Arial,sans-serif",background:"#f0f4f8",minHeight:"100vh",paddingBottom:40},
  header:{background:"linear-gradient(135deg,#1a237e 0%,#283593 100%)",padding:"16px 20px",color:"white",boxShadow:"0 2px 8px rgba(0,0,0,0.2)"},
  headerInner:{display:"flex",alignItems:"center",gap:14,maxWidth:600,margin:"0 auto"},
  logo:{fontSize:30}, appTitle:{fontWeight:700,fontSize:18,color:"white"},
  appSub:{fontSize:12,color:"rgba(255,255,255,0.75)",marginTop:1},
  savingBadge:{fontSize:12,color:"rgba(255,255,255,0.9)",background:"rgba(255,255,255,0.15)",borderRadius:8,padding:"4px 10px"},
  back:{background:"rgba(255,255,255,0.15)",border:"none",color:"white",fontSize:18,cursor:"pointer",borderRadius:8,padding:"4px 12px",fontWeight:700},
  container:{maxWidth:600,margin:"0 auto",padding:"20px 16px",display:"flex",flexDirection:"column",gap:12},
  empty:{textAlign:"center",padding:"40px 20px",color:"#888"},
  emptyTitle:{fontSize:18,fontWeight:600,marginTop:12,color:"#555"}, emptyText:{fontSize:14,marginTop:6},
  studentCard:{background:"white",borderRadius:14,padding:"14px 16px",display:"flex",alignItems:"center",gap:14,boxShadow:"0 1px 4px rgba(0,0,0,0.08)",cursor:"pointer"},
  studentAvatar:{width:46,height:46,borderRadius:"50%",background:"linear-gradient(135deg,#1a237e,#3949ab)",color:"white",display:"flex",alignItems:"center",justifyContent:"center",fontSize:20,fontWeight:700,flexShrink:0},
  studentInfo:{flex:1}, studentName:{fontWeight:700,fontSize:16,color:"#1a237e"},
  studentPhone:{fontSize:13,color:"#888",marginTop:2}, studentMeta:{fontSize:13,color:"#555",marginTop:4},
  chevron:{fontSize:24,color:"#ccc"},
  fab:{background:"linear-gradient(135deg,#1a237e,#3949ab)",color:"white",border:"none",borderRadius:14,padding:"14px 20px",fontSize:16,fontWeight:700,cursor:"pointer",boxShadow:"0 2px 8px rgba(26,35,126,0.3)"},
  searchBox:{display:"flex",alignItems:"center",background:"white",borderRadius:12,padding:"10px 14px",gap:8,boxShadow:"0 1px 4px rgba(0,0,0,0.08)"},
  searchIcon:{fontSize:16,flexShrink:0}, searchInput:{flex:1,border:"none",outline:"none",fontSize:15,fontFamily:"inherit",background:"transparent",minWidth:0},
  searchClear:{position:"absolute",right:12,top:"50%",transform:"translateY(-50%)",background:"none",border:"none",color:"#aaa",fontSize:16,cursor:"pointer",fontWeight:700,padding:0},
  searchClearInline:{background:"none",border:"none",color:"#aaa",fontSize:15,cursor:"pointer",padding:"0 2px",fontWeight:700,flexShrink:0},
  searchAddBtn:{background:"#1a237e",color:"white",border:"none",borderRadius:8,width:32,height:32,fontSize:18,fontWeight:700,cursor:"pointer",flexShrink:0,display:"flex",alignItems:"center",justifyContent:"center",marginLeft:4},
  addMenu:{position:"absolute",top:"100%",right:0,marginTop:6,background:"white",borderRadius:12,boxShadow:"0 4px 16px rgba(0,0,0,0.18)",padding:6,zIndex:50,display:"flex",flexDirection:"column",gap:4,minWidth:200},
  addMenuItem:{background:"#e8eaf6",color:"#1a237e",border:"none",borderRadius:8,padding:"12px 14px",fontSize:14,fontWeight:700,cursor:"pointer",textAlign:"left"},
  overlay:{position:"fixed",top:0,left:0,right:0,bottom:0,background:"rgba(0,0,0,0.5)",display:"flex",alignItems:"center",justifyContent:"center",zIndex:1000},
  dialog:{background:"white",borderRadius:18,padding:"28px 24px",maxWidth:320,width:"90%",textAlign:"center",boxShadow:"0 8px 32px rgba(0,0,0,0.2)"},
  dialogIcon:{fontSize:40,marginBottom:12}, dialogMsg:{fontSize:16,color:"#333",fontWeight:600,marginBottom:24,lineHeight:1.4},
  dialogBtns:{display:"flex",gap:10},
  dialogCancel:{flex:1,background:"#f0f0f0",color:"#555",border:"none",borderRadius:12,padding:"13px",fontSize:15,fontWeight:700,cursor:"pointer"},
  dialogConfirm:{flex:1,background:"#c62828",color:"white",border:"none",borderRadius:12,padding:"13px",fontSize:15,fontWeight:700,cursor:"pointer"},
  summaryRow:{display:"flex",gap:10},
  summaryBox:{flex:1,background:"white",borderRadius:12,padding:"12px 10px",textAlign:"center",boxShadow:"0 1px 4px rgba(0,0,0,0.07)"},
  summaryNum:{fontSize:22,fontWeight:800,color:"#1a237e"}, summaryLbl:{fontSize:11,color:"#888",marginTop:2},
  lessonCard:{background:"white",borderRadius:14,padding:"14px 16px",boxShadow:"0 1px 4px rgba(0,0,0,0.08)",display:"flex",flexDirection:"column",gap:10},
  lessonTop:{display:"flex",justifyContent:"space-between",alignItems:"flex-start"},
  lessonDate:{fontWeight:700,fontSize:15,color:"#1a237e"}, lessonDur:{fontSize:13,color:"#888",marginTop:2},
  lessonNum:{fontSize:13,fontWeight:600,color:"#3949ab",marginTop:2},
  tagSection:{display:"flex",flexDirection:"column",gap:4},
  tagLabel:{fontSize:11,color:"#888",fontWeight:600,textTransform:"uppercase"},
  tags:{display:"flex",flexWrap:"wrap",gap:5},
  tag:{background:"#e8eaf6",color:"#3949ab",borderRadius:6,padding:"3px 9px",fontSize:12,fontWeight:600},
  notes:{fontSize:13,color:"#555",background:"#fafafa",borderRadius:8,padding:"8px 10px"},
  lessonNotes:{fontSize:13,color:"#555",background:"#fff8f0",borderRadius:8,padding:"8px 10px",border:"1px solid #ffe0b2",whiteSpace:"pre-wrap",wordBreak:"break-word",overflowWrap:"break-word"},
  studentNotes:{fontSize:13,color:"#555",background:"#fffde7",borderRadius:8,padding:"8px 10px",border:"1px solid #fff9c4",whiteSpace:"pre-wrap",wordBreak:"break-word",overflowWrap:"break-word"},
  lessonActions:{display:"flex",gap:8,justifyContent:"flex-end"},
  editBtn:{background:"#e8eaf6",color:"#1a237e",border:"none",borderRadius:8,padding:"6px 14px",fontSize:13,fontWeight:600,cursor:"pointer"},
  delBtn:{background:"#ffebee",color:"#c62828",border:"none",borderRadius:8,padding:"6px 14px",fontSize:13,fontWeight:600,cursor:"pointer"},
  formCard:{background:"white",borderRadius:14,padding:"20px 16px",boxShadow:"0 1px 4px rgba(0,0,0,0.08)",display:"flex",flexDirection:"column",gap:6},
  label:{fontSize:13,fontWeight:700,color:"#555",marginTop:8},
  input:{border:"1.5px solid #e0e0e0",borderRadius:10,padding:"10px 12px",fontSize:15,width:"100%",boxSizing:"border-box",outline:"none",fontFamily:"inherit"},
  redDot:{position:"absolute",top:-2,right:-2,width:10,height:10,borderRadius:"50%",background:"#e53935",border:"2px solid #1a237e",pointerEvents:"none"},
  skipBtn:{background:"none",color:"#999",border:"1px solid #e0e0e0",borderRadius:8,padding:"6px 14px",fontSize:12,fontWeight:600,cursor:"pointer",alignSelf:"flex-start"},
  pickerBtn:{border:"1.5px solid #e0e0e0",borderRadius:10,padding:"10px 12px",fontSize:15,width:"100%",boxSizing:"border-box",background:"white",cursor:"pointer",display:"flex",alignItems:"center",justifyContent:"space-between",gap:8,fontFamily:"inherit",textAlign:"left",color:"#333"},
  pickerPanel:{border:"2px solid #3949ab",borderRadius:12,marginTop:6,background:"white",overflow:"hidden",boxShadow:"0 4px 14px rgba(26,35,126,0.18)"},
  pickerSearch:{border:"1.5px solid #c5cae9",borderRadius:8,margin:8,padding:"9px 12px",fontSize:14,width:"calc(100% - 16px)",boxSizing:"border-box",outline:"none",fontFamily:"inherit",background:"#eef0fa",color:"#1a237e"},
  pickerList:{maxHeight:260,overflowY:"auto"},
  pickerRow:{padding:"10px 12px",fontSize:14,cursor:"pointer",borderTop:"1px solid #f3f3f3",display:"flex",alignItems:"center",flexWrap:"wrap",gap:4,color:"#1a237e"},
  pickerRowActive:{padding:"10px 12px",fontSize:14,cursor:"pointer",borderTop:"1px solid #f3f3f3",display:"flex",alignItems:"center",flexWrap:"wrap",gap:4,color:"#1a237e",background:"#e8eaf6"},
  checkGrid:{display:"flex",flexWrap:"wrap",gap:7,marginBottom:4,alignItems:"flex-start"},
  checkActive:{background:"#3949ab",color:"white",border:"none",borderRadius:8,padding:"6px 12px",fontSize:13,fontWeight:600,cursor:"pointer",textAlign:"left",width:"auto",flexShrink:0},
  checkInactive:{background:"#f0f0f0",color:"#555",border:"1.5px solid #e0e0e0",borderRadius:8,padding:"6px 12px",fontSize:13,fontWeight:600,cursor:"pointer",textAlign:"left",width:"auto",flexShrink:0},
  btnPrimary:{background:"linear-gradient(135deg,#1a237e,#3949ab)",color:"white",border:"none",borderRadius:12,padding:"13px",fontSize:15,fontWeight:700,cursor:"pointer",marginTop:8,flex:1},
  btnDanger:{background:"#ffebee",color:"#c62828",border:"none",borderRadius:12,padding:"13px",fontSize:14,fontWeight:700,cursor:"pointer",marginTop:8},
  settingsBtn:{background:"rgba(255,255,255,0.15)",border:"none",color:"white",fontSize:20,cursor:"pointer",borderRadius:8,padding:"4px 12px",fontWeight:700},
  headerMenu:{position:"absolute",top:"100%",right:0,marginTop:6,background:"white",borderRadius:12,boxShadow:"0 4px 16px rgba(0,0,0,0.2)",padding:6,zIndex:100,display:"flex",flexDirection:"column",gap:4,minWidth:210},
  headerMenuItem:{background:"#e8eaf6",color:"#1a237e",border:"none",borderRadius:8,padding:"12px 14px",fontSize:14,fontWeight:700,cursor:"pointer",textAlign:"left",whiteSpace:"nowrap"},
  sectionTitle:{fontWeight:700,fontSize:15,color:"#1a237e",marginBottom:8},
  listRow:{display:"flex",alignItems:"center",justifyContent:"space-between",padding:"7px 0",borderBottom:"1px solid #f0f0f0"},
  listItem:{fontSize:14,color:"#333"},
  removeBtn:{background:"#ffebee",color:"#c62828",border:"none",borderRadius:6,padding:"3px 9px",fontSize:13,cursor:"pointer",fontWeight:700},
  addRow:{display:"flex",gap:8,marginTop:12,alignItems:"center"},
  addBtn:{background:"#1a237e",color:"white",border:"none",borderRadius:10,padding:"10px 14px",fontSize:13,fontWeight:700,cursor:"pointer",whiteSpace:"nowrap"},
  arrowBtn:{background:"#f0f0f0",color:"#555",border:"none",borderRadius:6,padding:"3px 7px",fontSize:12,cursor:"pointer",fontWeight:700},
  dragHandle:{cursor:"grab",color:"#bbb",fontSize:20,padding:"0 10px 0 2px",flexShrink:0,touchAction:"none",userSelect:"none"},
  editSmallBtn:{background:"#e8eaf6",color:"#1a237e",border:"none",borderRadius:6,padding:"3px 7px",fontSize:12,cursor:"pointer"},
  saveSmallBtn:{background:"#e8f5e9",color:"#2e7d32",border:"none",borderRadius:6,padding:"3px 7px",fontSize:13,cursor:"pointer",fontWeight:700},
  notesToggleBtn:{background:"#fff9c4",color:"#888",border:"1px solid #fff9c4",borderRadius:8,padding:"6px 12px",fontSize:13,fontWeight:600,cursor:"pointer",width:"100%",textAlign:"left"},
  totalBox:{display:"flex",justifyContent:"space-between",alignItems:"center",background:"white",borderRadius:12,padding:"12px 16px",boxShadow:"0 1px 4px rgba(0,0,0,0.08)"},
  totalLbl:{fontSize:13,fontWeight:600,color:"#888"},
  totalNum:{fontSize:20,fontWeight:800,color:"#1a237e"},
  fabSecondary:{background:"white",color:"#1a237e",border:"2px solid #1a237e",borderRadius:14,padding:"12px 20px",fontSize:15,fontWeight:700,cursor:"pointer"},
  typeBadge:{fontSize:11,fontWeight:600,color:"#e65100",background:"#fff3e0",borderRadius:6,padding:"1px 7px",marginLeft:4,whiteSpace:"nowrap",display:"inline-block"},
  calBox:{background:"white",borderRadius:16,padding:14,width:"94%",maxWidth:380,maxHeight:"92vh",overflowY:"auto",boxShadow:"0 8px 32px rgba(0,0,0,0.25)"},
  calGrid:{display:"grid",gridTemplateColumns:"repeat(7,1fr)",gap:4,marginTop:10},
  calDow:{textAlign:"center",fontSize:11,fontWeight:700,color:"#888",padding:"2px 0"},
  calDay:{textAlign:"center",padding:"10px 0",borderRadius:8,fontSize:14,fontWeight:600,color:"#1a237e",background:"#f5f6fb",cursor:"pointer",userSelect:"none"},
  calDayPast:{color:"#ccc",background:"transparent",cursor:"default",fontWeight:400},
  calDaySel:{background:"#1a237e",color:"white"},
  calDayAfter:{background:"#c62828",color:"white"},
  calDayExam:{background:"#ede7f6",color:"#4527a0",border:"2px solid #4527a0"},
  calDayToday:{border:"2px solid #2e7d32"},
  simEx:{border:"1px solid #e8eaf6",borderRadius:10,marginBottom:6,overflow:"hidden",background:"white"},
  simExHead:{display:"flex",alignItems:"center",gap:8,padding:"10px 12px",background:"#f5f6fb",cursor:"pointer",fontSize:14,color:"#1a237e"},
  simCount:{fontSize:12,color:"#888",fontWeight:600},
  simCheckRow:{display:"flex",alignItems:"center",gap:6,padding:"8px 12px",borderTop:"1px solid #f0f0f0",fontSize:13},
  simBtnOff:{width:40,height:34,borderRadius:8,border:"1px solid #e0e0e0",background:"#f5f5f5",color:"#999",fontSize:16,fontWeight:700,cursor:"pointer"},
  simOkOn:{width:40,height:34,borderRadius:8,border:"1px solid #2e7d32",background:"#2e7d32",color:"white",fontSize:16,fontWeight:700,cursor:"pointer"},
  simFailOn:{width:40,height:34,borderRadius:8,border:"1px solid #c62828",background:"#c62828",color:"white",fontSize:16,fontWeight:700,cursor:"pointer"},
  simToggleOff:{background:"#ede7f6",color:"#4527a0",border:"1px solid #d1c4e9",borderRadius:10,padding:"11px",fontSize:14,fontWeight:700,cursor:"pointer",width:"100%"},
  simToggleOn:{background:"#4527a0",color:"white",border:"1px solid #4527a0",borderRadius:10,padding:"11px",fontSize:14,fontWeight:700,cursor:"pointer",width:"100%"},
  simFailureRow:{fontSize:12,color:"#555",padding:"3px 2px"},
  checksBox:{background:"#faf5ff",borderRadius:10,padding:10,marginTop:6},
  checkEditRow:{display:"flex",alignItems:"center",gap:6,padding:"5px 0"},
  smartLessonBtn:{background:"linear-gradient(135deg,#1565c0,#1976d2)",color:"white",border:"none",borderRadius:12,padding:"13px 14px",fontSize:15,fontWeight:700,cursor:"pointer",width:"100%",boxShadow:"0 2px 8px rgba(21,101,192,0.3)"},
  qCard:{background:"white",borderRadius:12,padding:"10px 14px",minHeight:60,boxShadow:"0 1px 4px rgba(0,0,0,0.08)",display:"flex",flexDirection:"column",justifyContent:"center",gap:3},
  qCat:{fontSize:11,fontWeight:700,color:"#888",textTransform:"uppercase"},
  extraPill:{marginLeft:8,fontSize:10,fontWeight:700,color:"#4527a0",background:"#ede7f6",borderRadius:6,padding:"1px 6px",textTransform:"none",whiteSpace:"nowrap"},
  qText:{fontSize:17,fontWeight:700,color:"#1a237e",lineHeight:1.3},
  qAnswer:{background:"#e8f5e9",border:"1px solid #a5d6a7",color:"#1b5e20",borderRadius:10,padding:"10px 12px",fontSize:15,lineHeight:1.4,fontWeight:600},
  qResults:{background:"white",border:"1.5px solid #e0e0e0",borderRadius:10,maxHeight:260,overflowY:"auto"},
  qClearBtn:{position:"absolute",right:7,top:"50%",transform:"translateY(-50%)",background:"#e0e0e0",color:"#555",border:"none",borderRadius:"50%",width:26,height:26,fontSize:13,fontWeight:700,cursor:"pointer",padding:0,lineHeight:"26px"},
  qResultRowActive:{padding:"9px 12px",borderTop:"1px solid #f0f0f0",cursor:"pointer",background:"#e8eaf6"},
  qResultRow:{padding:"9px 12px",borderTop:"1px solid #f0f0f0",cursor:"pointer"},
  cardToggle:{background:"none",border:"none",padding:0,width:"100%",display:"flex",alignItems:"center",gap:8,cursor:"pointer",fontSize:15,fontWeight:800,color:"#1a237e",fontFamily:"inherit"},
  routeTitleTag:{background:"#e8f5e9",color:"#2e7d32",fontSize:13,fontWeight:700,borderRadius:8,padding:"3px 9px"},
  lessonTagsToggle:{background:"#e8eaf6",color:"#1a237e",border:"none",borderRadius:10,padding:"9px 12px",fontSize:13,fontWeight:700,width:"100%",display:"flex",justifyContent:"space-between",alignItems:"center",cursor:"pointer",textAlign:"left",fontFamily:"inherit"},
  bookedRow:{display:"flex",alignItems:"center",gap:8,padding:"8px 0",borderTop:"1px solid #f0f0f0",flexWrap:"wrap"},
  examBadge:{fontSize:11,fontWeight:600,color:"#4527a0",background:"#ede7f6",borderRadius:6,padding:"1px 7px",marginLeft:4,whiteSpace:"nowrap",display:"inline-block"},
  examBadgeSoon:{fontSize:11,fontWeight:700,color:"#c62828",background:"#ffebee",borderRadius:6,padding:"1px 7px",marginLeft:4,whiteSpace:"nowrap",display:"inline-block"},
  examBadgePast:{fontSize:11,fontWeight:600,color:"#757575",background:"#eeeeee",borderRadius:6,padding:"1px 7px",marginLeft:4,whiteSpace:"nowrap",display:"inline-block"},
  autoBadge:{fontSize:11,fontWeight:600,color:"#00695c",background:"#e0f2f1",borderRadius:6,padding:"1px 7px",marginLeft:4,whiteSpace:"nowrap",display:"inline-block"},
  completedBadge:{fontSize:11,fontWeight:600,color:"#2e7d32",background:"#e8f5e9",borderRadius:6,padding:"1px 7px",marginLeft:4,whiteSpace:"nowrap",display:"inline-block"},
  sectionDivider:{fontSize:12,fontWeight:700,color:"#2e7d32",margin:"14px 2px 2px",textTransform:"uppercase",letterSpacing:0.3},
  progressBtn:{background:"#e3f2fd",color:"#1565c0",border:"1px solid #bbdefb",borderRadius:8,padding:"10px 14px",fontSize:14,fontWeight:700,cursor:"pointer",width:"100%"},
  progressBox:{background:"white",borderRadius:12,padding:"14px 16px",boxShadow:"0 1px 4px rgba(0,0,0,0.08)",marginTop:8},
  missTag:{background:"#ffebee",color:"#c62828",borderRadius:6,padding:"3px 9px",fontSize:12,fontWeight:600},
  listRowCol:{display:"flex",flexDirection:"column",padding:"9px 0",borderBottom:"1px solid #f0f0f0"},
  reqChip:{background:"#f0f0f0",color:"#888",border:"1px solid #e0e0e0",borderRadius:6,padding:"3px 9px",fontSize:12,fontWeight:600,cursor:"pointer"},
  reqChipActive:{background:"#1a237e",color:"white",border:"1px solid #1a237e",borderRadius:6,padding:"3px 9px",fontSize:12,fontWeight:600,cursor:"pointer"},
  linkToggleBtn:{background:"#f3e5f5",color:"#6a1b9a",border:"1px solid #e1bee7",borderRadius:8,padding:"5px 10px",fontSize:12,fontWeight:600,cursor:"pointer"},
  linkChip:{background:"#f0f0f0",color:"#666",border:"1px solid #e0e0e0",borderRadius:6,padding:"4px 10px",fontSize:12,fontWeight:600,cursor:"pointer"},
  linkChipActive:{background:"#6a1b9a",color:"white",border:"1px solid #6a1b9a",borderRadius:6,padding:"4px 10px",fontSize:12,fontWeight:600,cursor:"pointer"},
  schedTime:{fontSize:14,color:"#1565c0",fontWeight:700,marginTop:3},
  schedTimeBig:{fontSize:20,fontWeight:800,color:"#1565c0"},
  schedEndTime:{fontSize:11,color:"#aaa",fontWeight:600,marginTop:1},
  dayNav:{display:"flex",alignItems:"center",background:"white",borderRadius:12,padding:"10px 12px",boxShadow:"0 1px 4px rgba(0,0,0,0.08)"},
  dayNavBtn:{background:"#e8eaf6",color:"#1a237e",border:"none",borderRadius:10,width:38,height:38,fontSize:20,fontWeight:700,cursor:"pointer",display:"flex",alignItems:"center",justifyContent:"center",flexShrink:0},
  dayNavDate:{fontSize:15,fontWeight:700,color:"#1a237e",whiteSpace:"nowrap",overflow:"hidden",textOverflow:"ellipsis",maxWidth:"100%"},
  countBadge:{background:"#e3f2fd",color:"#1565c0",fontSize:10,fontWeight:700,borderRadius:10,padding:"2px 6px",whiteSpace:"nowrap"},
  fuelBadge:{background:"#fffde7",color:"#8d6e00",border:"1px solid #ffe082",fontSize:11,fontWeight:700,borderRadius:10,padding:"2px 9px",whiteSpace:"nowrap"},
  collectedBadge:{background:"#f3e5f5",color:"#6a1b9a",fontSize:11,fontWeight:700,borderRadius:10,padding:"3px 10px",whiteSpace:"nowrap"},
  diffBadgeUp:{background:"#fff3e0",color:"#e65100",fontSize:11,fontWeight:700,borderRadius:10,padding:"3px 10px",whiteSpace:"nowrap"},
  diffBadgeDown:{background:"#e3f2fd",color:"#1565c0",fontSize:11,fontWeight:700,borderRadius:10,padding:"3px 10px",whiteSpace:"nowrap"},
  diffBadgeZero:{background:"#e8f5e9",color:"#2e7d32",fontSize:11,fontWeight:700,borderRadius:10,padding:"3px 10px",whiteSpace:"nowrap"},
  feeBadge:{background:"#e8f5e9",color:"#2e7d32",fontSize:10,fontWeight:700,borderRadius:10,padding:"2px 6px",whiteSpace:"nowrap"},
  hoursBadge:{background:"#fff3e0",color:"#e65100",fontSize:10,fontWeight:700,borderRadius:10,padding:"2px 6px",whiteSpace:"nowrap"},
  incomeTotalCard:{background:"linear-gradient(135deg,#2e7d32,#43a047)",borderRadius:14,padding:"18px 16px",color:"white",textAlign:"center",boxShadow:"0 2px 8px rgba(46,125,50,0.3)"},
  incomeTotalLbl:{fontSize:13,color:"rgba(255,255,255,0.9)",fontWeight:600},
  incomeTotalNum:{fontSize:32,fontWeight:800,marginTop:4},
  incomePendingCard:{background:"#fff8e1",border:"1px solid #ffe082",borderRadius:12,padding:"12px 14px",display:"flex",justifyContent:"space-between",alignItems:"center",gap:8},
  incomePendingLbl:{fontSize:12,color:"#8d6e00",fontWeight:600,flex:1},
  incomePendingNum:{fontSize:16,fontWeight:800,color:"#e65100"},
  pendingRow:{display:"flex",justifyContent:"space-between",fontSize:13,color:"#555",background:"white",borderRadius:10,padding:"9px 12px",boxShadow:"0 1px 3px rgba(0,0,0,0.06)"},
  pendingDateLink:{color:"#555",fontWeight:600,cursor:"pointer",textDecoration:"underline"},
  pendingNameLink:{color:"#1a237e",fontWeight:700,cursor:"pointer",textDecoration:"underline"},
  viberBtn:{background:"#1565c0",color:"white",border:"none",borderRadius:10,padding:"11px",fontSize:14,fontWeight:700,cursor:"pointer",width:"100%",marginTop:10},
  completeBtn:{background:"#2e7d32",color:"white",border:"none",borderRadius:10,padding:"11px",fontSize:14,fontWeight:700,cursor:"pointer",width:"100%"},
  sentTag:{background:"#e8f5e9",color:"#2e7d32",border:"1px solid #a5d6a7",borderRadius:10,padding:"10px",fontSize:13,fontWeight:700,textAlign:"center",marginTop:10},
  sortBtn:{background:"#e8eaf6",color:"#1a237e",border:"none",borderRadius:8,padding:"6px 12px",fontSize:12,fontWeight:700,cursor:"pointer"},
  soundGrid:{display:"grid",gridTemplateColumns:"1fr 1fr",gap:10},
  soundBtn:{background:"linear-gradient(135deg,#1a237e,#3949ab)",color:"white",border:"none",borderRadius:14,padding:"12px 10px",cursor:"pointer",boxShadow:"0 2px 6px rgba(26,35,126,0.25)",display:"flex",flexDirection:"column",alignItems:"center",justifyContent:"center",gap:6,height:90},
  soundBtnIcon:{fontSize:18},
  manageBtn:{background:"#e8eaf6",color:"#1a237e",border:"none",borderRadius:10,padding:"11px",fontSize:14,fontWeight:700,cursor:"pointer",width:"100%"},
  soundBtnText:{fontSize:13,fontWeight:700,textAlign:"center",lineHeight:1.25,display:"-webkit-box",WebkitLineClamp:3,WebkitBoxOrient:"vertical",overflow:"hidden"},
  modeActive:{flex:1,background:"#1a237e",color:"white",border:"none",borderRadius:8,padding:"9px 6px",fontSize:11,fontWeight:700,cursor:"pointer"},
  modeInactive:{flex:1,background:"#f0f0f0",color:"#888",border:"1px solid #e0e0e0",borderRadius:8,padding:"9px 6px",fontSize:11,fontWeight:600,cursor:"pointer"},
  soundTypeActive:{background:"#1565c0",color:"white",border:"none",borderRadius:8,padding:"8px 12px",fontSize:12,fontWeight:700,cursor:"pointer"},
  soundTypeInactive:{background:"#f0f0f0",color:"#666",border:"1px solid #e0e0e0",borderRadius:8,padding:"8px 12px",fontSize:12,fontWeight:600,cursor:"pointer"},
  todayTag:{fontSize:10,fontWeight:700,color:"#2e7d32",background:"#e8f5e9",borderRadius:10,padding:"2px 6px",whiteSpace:"nowrap"},
  todayBtn:{background:"#e8f5e9",color:"#2e7d32",border:"1.5px solid #a5d6a7",borderRadius:10,padding:"8px 18px",fontSize:13,fontWeight:700,cursor:"pointer",alignSelf:"center"},
  row2:{display:"flex",gap:10},
  nextCard:{background:"linear-gradient(135deg,#1565c0,#1976d2)",borderRadius:14,padding:"14px 16px",color:"white",cursor:"pointer",boxShadow:"0 2px 8px rgba(21,101,192,0.3)"},
  nextLabel:{fontSize:12,color:"rgba(255,255,255,0.85)",fontWeight:600},
  nextMain:{fontSize:18,fontWeight:800,marginTop:3},
  nextWhen:{fontSize:13,color:"rgba(255,255,255,0.9)",marginTop:3},
  progressWrap:{background:"white",borderRadius:12,padding:"12px 14px",boxShadow:"0 1px 4px rgba(0,0,0,0.07)"},
  progressLbl:{fontSize:12,fontWeight:600,color:"#888"},
  progressTrack:{background:"#eee",borderRadius:8,height:10,overflow:"hidden"},
  progressFill:{height:"100%",borderRadius:8,transition:"width 0.3s"},
  convertBtn:{background:"#e8eaf6",color:"#1a237e",border:"1px solid #c5cae9",borderRadius:8,padding:"8px 18px",fontSize:13,fontWeight:700,cursor:"pointer",marginTop:4,alignSelf:"flex-start",width:"100%",boxSizing:"border-box"},
  convertedTag:{color:"#2e7d32",fontSize:13,fontWeight:700,marginTop:4},
  payBtn:{background:"#fff3e0",color:"#e65100",border:"1px solid #ffcc80",borderRadius:8,padding:"8px 18px",fontSize:13,fontWeight:700,cursor:"pointer",marginTop:4,alignSelf:"flex-start",width:"100%",boxSizing:"border-box"},
  paidTagBtn:{background:"#e8f5e9",color:"#2e7d32",border:"1px solid #a5d6a7",borderRadius:8,padding:"8px 18px",fontSize:13,fontWeight:700,cursor:"pointer",marginTop:4,alignSelf:"flex-start",width:"100%",boxSizing:"border-box"},
  schedStudent:{fontSize:14,color:"#1a237e",fontWeight:600,cursor:"pointer",textDecoration:"underline"},
  schedStudentGone:{fontSize:14,color:"#999",fontWeight:600,fontStyle:"italic"},
};
