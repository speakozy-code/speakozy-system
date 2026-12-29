import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { onAuthStateChanged, signInWithEmailAndPassword, signOut, type User } from "firebase/auth";
import { enableNetwork } from "firebase/firestore";
import { auth, firestore } from "../services/firebase";
import { CloudRepository, requestAccount, type AccountRow, type CloudBackup, type PendingAccount } from "../services/cloudRepository";
import { EMPTY_DATA, type AcademyData, type AttendanceStatus, type Profile, type TeacherAccount } from "../domain/types";
import { canAccessFinance, isMarketingRole } from "../domain/permissions";
import { deleteTeacher, ensureStudentCodes, pruneOrphanAttendance } from "../domain/utils";
import { applyAttendanceDeltas } from "../domain/attendance-deltas";
import { addAutomaticFormerCustomerCopies } from "../domain/automatic-former-copies";
import { convertEarlyFormingGroups } from "../domain/forming";
import { previewData } from "../domain/demo";

type Phase = "loading" | "signed-out" | "ready" | "error";
export interface Toast { text: string; tone: "success" | "error" | "info" }

const clone = <T,>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const localKey = "spk-hub";
const AUTH_START_TIMEOUT_MS = 20_000;
const DATA_LOAD_TIMEOUT_MS = 75_000;

function isTransientConnectionError(error: unknown): boolean {
  const value = error as { code?: string; message?: string };
  const message = String(value?.message ?? error ?? "").toLowerCase();
  return ["unavailable", "deadline-exceeded", "cancelled"].includes(String(value?.code ?? ""))
    || /client is offline|network request failed|could not reach cloud firestore|offline/.test(message);
}

function readableLoadError(error: unknown): string {
  if (isTransientConnectionError(error)) return "تعذّر الاتصال بـFirestore. افحص اتصال الإنترنت أو وصول الشبكة إلى Firebase، ثم اختر «إعادة المحاولة». إذا استمر الخطأ، أرسل هذه الرسالة للدعم الفني؛ فهو خطأ اتصال وليس دليلًا وحده على رفض الصلاحيات.";
  const code = String((error as { code?: string })?.code ?? "");
  if (code.includes("permission-denied")) return "الحساب مسجل الدخول لكن Firestore رفض قراءة بيانات النظام. راجع صلاحية الحساب وقواعد المشروع الحالية.";
  return error instanceof Error ? error.message : "تعذر تحميل بيانات النظام.";
}

function localData(): AcademyData {
  try {
    const raw = localStorage.getItem(localKey);
    const value = raw ? JSON.parse(raw) as AcademyData : clone(EMPTY_DATA);
    ensureStudentCodes(value);
    return value;
  } catch { const value = clone(EMPTY_DATA); ensureStudentCodes(value); return value; }
}

function readHistory(key: string): string[] {
  try {
    const value = JSON.parse(localStorage.getItem(key) ?? "[]") as unknown;
    return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string").slice(-50) : [];
  } catch { return []; }
}

/**
 * Who the copy saved on this device belongs to. It lets the system open at once with the last data this
 * same account saw, while the live data loads behind it. It is a display hint only: real access is still
 * decided by the server rules, and nothing can be edited until the live data has arrived.
 */
const sessionKey = "spk-hub-session";
function readCachedProfile(): Profile | null {
  if (import.meta.env.DEV) return null;
  try {
    if (!localStorage.getItem(localKey)) return null;
    const value = JSON.parse(localStorage.getItem(sessionKey) ?? "null") as Partial<Profile> | null;
    if (!value?.uid || !["owner", "admin", "teacher", "marketer", "marketing"].includes(String(value.role))) return null;
    return { uid: value.uid, email: value.email ?? "", role: value.role as Profile["role"], teacherName: value.teacherName ?? "" };
  } catch { return null; }
}
function rememberCachedProfile(profile: Profile | null): void {
  try {
    if (profile) localStorage.setItem(sessionKey, JSON.stringify({ uid: profile.uid, email: profile.email, role: profile.role, teacherName: profile.teacherName }));
    else localStorage.removeItem(sessionKey);
  } catch { /* storage can be unavailable */ }
}

export function useAcademy() {
  const [cachedProfile] = useState(readCachedProfile);
  const [phase, setPhase] = useState<Phase>(cachedProfile ? "ready" : "loading");
  const [profile, setProfile] = useState<Profile | null>(cachedProfile);
  // True while the saved copy is on screen and the live data has not arrived yet: view only.
  const [syncing, setSyncing] = useState(Boolean(cachedProfile));
  const syncingRef = useRef(syncing);
  const markSyncing = useCallback((value: boolean) => { syncingRef.current = value; setSyncing(value); }, []);
  const [data, setData] = useState<AcademyData>(() => {
    const value = import.meta.env.DEV ? previewData() : localData();
    ensureStudentCodes(value);
    return value;
  });
  const [saving, setSaving] = useState(false);
  const [toast, setToast] = useState<Toast | null>(null);
  const [backups, setBackups] = useState<CloudBackup[]>([]);
  const [backupsLoading, setBackupsLoading] = useState(false);
  const [backupsLoaded, setBackupsLoaded] = useState(false);
  const [teacherAccounts, setTeacherAccounts] = useState<TeacherAccount[]>([]);
  const [error, setError] = useState("");
  const repository = useRef<CloudRepository | null>(null);
  const loadAttempt = useRef(0);
  const teacherUnsubscribe = useRef<(() => void) | null>(null);
  const attendanceUnsubscribe = useRef<(() => void) | null>(null);
  const attendanceFlushTimer = useRef<number | null>(null);
  const attendanceBuffer = useRef<import("../domain/attendance-deltas").AttendanceDelta[]>([]);
  const clearAttendanceFlush = useCallback(() => {
    if (attendanceFlushTimer.current !== null) { window.clearTimeout(attendanceFlushTimer.current); attendanceFlushTimer.current = null; }
    attendanceBuffer.current = [];
  }, []);
  const currentData = useRef(data);
  const saveQueue = useRef(Promise.resolve());
  const undoStack = useRef<string[]>([]);
  const redoStack = useRef<string[]>([]);
  const historyKey = useRef("spk-hub-undo");
  const historyReady = useRef(false);

  useEffect(() => { currentData.current = data; }, [data]);
  useEffect(() => {
    if (!toast) return undefined;
    const timer = window.setTimeout(() => setToast(null), 3500);
    return () => window.clearTimeout(timer);
  }, [toast]);

  const persistLocal = useCallback((value: AcademyData) => {
    try { localStorage.setItem(localKey, JSON.stringify(value)); } catch { /* storage can be unavailable */ }
  }, []);

  const loadUser = useCallback(async (user: User) => {
    const attemptId = ++loadAttempt.current;
    // Keep the saved copy on screen only if it belongs to the account that is actually signed in.
    const keepCached = syncingRef.current && cachedProfile?.uid === user.uid;
    if (!keepCached) { markSyncing(false); setPhase("loading"); }
    setError("");
    repository.current?.dispose();
    repository.current = null;
    teacherUnsubscribe.current?.();
    teacherUnsubscribe.current = null;
    attendanceUnsubscribe.current?.();
    attendanceUnsubscribe.current = null;
    clearAttendanceFlush();
    setBackups([]);
    setBackupsLoaded(false);
    setBackupsLoading(false);
    let lastError: unknown;
    const waits = [0, 800, 1800];
    for (let attempt = 0; attempt < waits.length; attempt += 1) {
      if (waits[attempt]) await new Promise((resolve) => window.setTimeout(resolve, waits[attempt]));
      if (attemptId !== loadAttempt.current) return;
      let attemptRepository: CloudRepository | null = null;
      try {
        await enableNetwork(firestore);
        const repo = new CloudRepository(user);
        attemptRepository = repo;
        repository.current?.dispose();
        repository.current = repo;
        const loaded = await repo.load(keepCached ? cachedProfile?.role : undefined);
        if (attemptId !== loadAttempt.current) return;
        const combined = canAccessFinance(loaded.profile.role) ? loaded.data : { ...loaded.data, finance: [] };
        const isStaff = loaded.profile.role === "owner" || loaded.profile.role === "admin";
        const convertedForming = isStaff && convertEarlyFormingGroups(combined);
        const migratedCodes = ensureStudentCodes(combined);
        if ((migratedCodes || convertedForming) && isStaff && !import.meta.env.DEV) {
          try { await repo.save(combined); }
          catch (migrationError) { console.warn("Student-code migration will be retried on a later save", migrationError); }
        }
        setTeacherAccounts(repo.getTeacherDirectory());
        setBackups([]);
        setBackupsLoaded(false);
        historyKey.current = `spk-hub-undo-${user.uid}`;
        undoStack.current = readHistory(historyKey.current);
        redoStack.current = readHistory(historyKey.current.replace("undo", "redo"));
        if (!undoStack.current.length && loaded.profile.role === "owner") undoStack.current = readHistory("spk-hub-undo");
        if (!redoStack.current.length && loaded.profile.role === "owner") redoStack.current = readHistory("spk-hub-redo");
        currentData.current = combined;
        setData(combined);
        persistLocal(combined);
        setProfile(loaded.profile);
        rememberCachedProfile(loaded.profile);
        teacherUnsubscribe.current?.();
        teacherUnsubscribe.current = repo.watchTeacherAccounts(() => currentData.current, setTeacherAccounts);
        attendanceUnsubscribe.current?.();
        clearAttendanceFlush();
        attendanceUnsubscribe.current = repo.watchAttendance((changes) => {
          attendanceBuffer.current.push(...changes);
          if (attendanceFlushTimer.current !== null) return;
          attendanceFlushTimer.current = window.setTimeout(() => {
            attendanceFlushTimer.current = null;
            const pending = attendanceBuffer.current.splice(0);
            if (!pending.length) return;
            const current = currentData.current;
            const attendance = applyAttendanceDeltas(current.attendance, pending);
            if (attendance === current.attendance) return;
            const next = { ...current, attendance };
            currentData.current = next;
            setData(next);
            persistLocal(next);
          }, 1500);
        });
        historyReady.current = true;
        markSyncing(false);
        setPhase("ready");
        return;
      } catch (loadError: unknown) {
        attemptRepository?.dispose();
        lastError = loadError;
        console.error(`Speakozy load failed (attempt ${attempt + 1})`, loadError);
        if (!isTransientConnectionError(loadError) || attempt === waits.length - 1) break;
      }
    }
    if (attemptId !== loadAttempt.current) return;
    repository.current?.dispose();
    repository.current = null;
    markSyncing(false);
    // A refused account (stopped, or role removed) must not see the saved copy next time.
    if (!isTransientConnectionError(lastError)) rememberCachedProfile(null);
    setError(readableLoadError(lastError));
    setPhase("error");
  }, [persistLocal, clearAttendanceFlush, cachedProfile, markSyncing]);

  const retryConnection = useCallback(() => {
    const user = auth.currentUser;
    if (!user) { setPhase("signed-out"); return; }
    void loadUser(user);
  }, [loadUser]);

  const persistHistory = useCallback(() => {
    try {
      localStorage.setItem(historyKey.current, JSON.stringify(undoStack.current.slice(-50)));
      localStorage.setItem(historyKey.current.replace("undo", "redo"), JSON.stringify(redoStack.current.slice(-50)));
    } catch { /* history remains available for this session */ }
  }, []);

  // Writing the whole local cache + the undo/redo history (up to 50 full snapshots each)
  // to localStorage is expensive (repeated JSON.stringify of the entire dataset). Doing it
  // synchronously on every single edit (every click, every field change) is what was freezing
  // the page as the data grew. We still keep the in-memory undo/redo stacks fully up to date
  // immediately (so undo/redo always works), we only defer the localStorage writes themselves.
  const deferredPersistTimer = useRef<number | null>(null);
  const deferredPersistValue = useRef<AcademyData | null>(null);
  const deferredHistoryDirty = useRef(false);
  const flushDeferredPersist = useCallback(() => {
    if (deferredPersistTimer.current !== null) { window.clearTimeout(deferredPersistTimer.current); deferredPersistTimer.current = null; }
    if (deferredPersistValue.current) { persistLocal(deferredPersistValue.current); deferredPersistValue.current = null; }
    if (deferredHistoryDirty.current) { persistHistory(); deferredHistoryDirty.current = false; }
  }, [persistLocal, persistHistory]);
  const scheduleDeferredPersist = useCallback((value: AcademyData, markHistoryDirty: boolean) => {
    deferredPersistValue.current = value;
    if (markHistoryDirty) deferredHistoryDirty.current = true;
    if (deferredPersistTimer.current !== null) return;
    deferredPersistTimer.current = window.setTimeout(() => { deferredPersistTimer.current = null; flushDeferredPersist(); }, 400);
  }, [flushDeferredPersist]);
  useEffect(() => {
    const flush = () => flushDeferredPersist();
    window.addEventListener("beforeunload", flush);
    document.addEventListener("visibilitychange", flush);
    return () => {
      window.removeEventListener("beforeunload", flush);
      document.removeEventListener("visibilitychange", flush);
      flushDeferredPersist();
    };
  }, [flushDeferredPersist]);

  const enqueueSave = useCallback((value: AcademyData) => {
    if (import.meta.env.DEV) {
      setToast({ text: "معاينة تجريبية: التعديل محلي فقط ولم يتم الاتصال بـ Firebase.", tone: "info" });
      return;
    }
    const repo = repository.current;
    if (!repo) return;
    setSaving(true);
    saveQueue.current = saveQueue.current
      .then(() => repo.save(value))
      .then((result) => {
        setToast(result === "preview"
          ? { text: "تغييرات المعاينة محلية فقط؛ لم تُكتب في Firebase.", tone: "info" }
          : { text: "تم الحفظ والمزامنة.", tone: "success" });
      })
      .catch((saveError: unknown) => {
        console.error("Speakozy save failed", saveError);
        setToast({ text: "تعذر الحفظ الآن. التعديل محفوظ على هذا الجهاز وسيعاد عند المحاولة التالية.", tone: "error" });
      })
      .finally(() => setSaving(false));
  }, []);

  const commit = useCallback((mutate: (draft: AcademyData) => void, message?: string) => {
    if (syncingRef.current) { setToast({ text: "ثانية واحدة، بنجيب آخر تحديث وبعدها تقدر تعدّل.", tone: "info" }); return; }
    const prior = JSON.stringify(currentData.current);
    const next = JSON.parse(prior) as AcademyData; // reuse the serialized snapshot instead of stringifying the same data twice
    mutate(next);
    pruneOrphanAttendance(next);
    ensureStudentCodes(next);
    if (!canAccessFinance(profile?.role)) next.finance = [];
    const current = JSON.stringify(next);
    if (prior === current) return;
    let historyDirty = false;
    if (historyReady.current && prior !== current) {
      undoStack.current.push(prior);
      if (undoStack.current.length > 50) undoStack.current.shift();
      redoStack.current = [];
      historyDirty = true;
    }
    repository.current?.recordAttendanceIntent(currentData.current.attendance, next.attendance);
    currentData.current = next;
    setData(next);
    scheduleDeferredPersist(next, historyDirty);
    if (message) setToast({ text: message, tone: "success" });
    enqueueSave(next);
  }, [enqueueSave, scheduleDeferredPersist, profile]);

  const restoreHistory = useCallback((direction: "undo" | "redo") => {
    if (syncingRef.current) return;
    const source = direction === "undo" ? undoStack.current : redoStack.current;
    const target = direction === "undo" ? redoStack.current : undoStack.current;
    const snapshot = source.pop();
    if (!snapshot) return;
    try {
      target.push(JSON.stringify(currentData.current));
      if (target.length > 50) target.shift();
      const next = JSON.parse(snapshot) as AcademyData; // snapshot is already a fresh, independent deep copy
      if (!canAccessFinance(profile?.role)) next.finance = [];
      repository.current?.recordAttendanceIntent(currentData.current.attendance, next.attendance);
      currentData.current = next;
      setData(next);
      scheduleDeferredPersist(next, true);
      enqueueSave(next);
      setToast({ text: direction === "undo" ? "تم التراجع عن آخر إجراء." : "تمت إعادة الإجراء." , tone: "success" });
    } catch (restoreError) {
      console.error("Speakozy history restore failed", restoreError);
      setToast({ text: "تعذر استعادة هذا التغيير.", tone: "error" });
    }
  }, [enqueueSave, scheduleDeferredPersist, profile]);
  const undo = useCallback(() => restoreHistory("undo"), [restoreHistory]);
  const redo = useCallback(() => restoreHistory("redo"), [restoreHistory]);

  const refreshBackups = useCallback(async () => {
    const repo = repository.current;
    if (!repo || import.meta.env.DEV || repo.profile.role === "teacher" || isMarketingRole(repo.profile.role)) { setBackups((rows) => rows.length ? [] : rows); return []; }
    setBackupsLoading(true);
    try { const values = await repo.listBackups(); setBackups(values); setBackupsLoaded(true); return values; }
    catch (backupError) { console.warn("Backup list unavailable", backupError); return []; }
    finally { setBackupsLoading(false); }
  }, []);

  const loadBackups = useCallback(async () => {
    if (backupsLoaded) return backups;
    return refreshBackups();
  }, [backupsLoaded, backups, refreshBackups]);

  const deleteAllBackups = useCallback(async () => {
    const repo = repository.current;
    if (!repo || profile?.role !== "owner") throw new Error("مسح النسخ متاح للمالك فقط.");
    const deletedCount = await repo.deleteAllBackups();
    await refreshBackups();
    setToast({ text: deletedCount ? `اتمسح ${deletedCount} نسخة قديمة.` : "مفيش نسخ أقدم من 10 أيام تتمسح.", tone: "success" });
    return deletedCount;
  }, [profile, refreshBackups]);

  const refreshMarketingProjection = useCallback(async () => {
    if (profile?.role !== "owner") return;
    const repo = repository.current;
    if (!repo || import.meta.env.DEV) { setToast({ text: "المعاينة لا تكتب إلى Firebase.", tone: "info" }); return; }
    try { await repo.refreshMarketingProjection(currentData.current); setToast({ text: "تم تحديث إسقاط إحصائيات التسويق.", tone: "success" }); }
    catch (projectionError) { console.warn("Marketing projection update failed", projectionError); setToast({ text: "تعذر تحديث الإحصائيات. راجع قواعد hub/marketing.", tone: "error" }); }
  }, [profile]);

  const createAccount = useCallback(async (input: { email: string; password: string; role: "admin" | "teacher" | "marketer"; teacherName?: string }) => {
    if (profile?.role !== "owner") throw new Error("إنشاء الحسابات متاح للمالك فقط.");
    const repo = repository.current;
    if (!repo || import.meta.env.DEV) throw new Error("المعاينة لا تنشئ حسابات حقيقية.");
    await repo.createAccount(input);
  }, [profile]);

  const listPendingAccounts = useCallback(async () => { const repo = repository.current; return repo && !import.meta.env.DEV ? repo.listPendingAccounts() : []; }, []);
  const decidePendingAccount = useCallback(async (account: PendingAccount, decision: { role: "admin" | "teacher" | "marketer"; teacherName?: string } | null) => {
    if (profile?.role !== "owner") throw new Error("الموافقة على الحسابات متاحة للمالك فقط.");
    const repo = repository.current;
    if (!repo || import.meta.env.DEV) throw new Error("المعاينة لا تعدّل حسابات حقيقية.");
    await repo.decidePendingAccount(account, decision);
  }, [profile]);
  const listAccounts = useCallback(async () => { const repo = repository.current; return repo && !import.meta.env.DEV && profile?.role === "owner" ? repo.listAccounts() : []; }, [profile]);
  const setAccountRole = useCallback(async (account: AccountRow, role: "admin" | "teacher" | "marketer" | "disabled", teacherName?: string) => {
    if (profile?.role !== "owner") throw new Error("تعديل الحسابات متاح للمالك فقط.");
    const repo = repository.current;
    if (!repo || import.meta.env.DEV) throw new Error("المعاينة لا تعدّل حسابات حقيقية.");
    await repo.setAccountRole(account, role, teacherName);
  }, [profile]);
  const signUp = useCallback(async (input: { name: string; email: string; password: string }) => {
    if (import.meta.env.DEV) throw new Error("المعاينة لا تنشئ حسابات حقيقية.");
    await requestAccount(input);
  }, []);

  const deleteTeacherFromSystem = useCallback(async (name: string): Promise<boolean> => {
    if (profile?.role !== "owner") throw new Error("حذف المدرس متاح للمالك فقط.");
    const repo = repository.current;
    if (!repo && !import.meta.env.DEV) throw new Error("تعذر الاتصال بالنظام؛ لم يتم حذف المدرس.");
    const next = clone(currentData.current);
    deleteTeacher(next, name);
    setSaving(true);
    try {
      if (repo && !import.meta.env.DEV) {
        await saveQueue.current;
        await repo.save(next);
        currentData.current = next;
        setData(next);
        persistLocal(next);
        const accountDisabled = await repo.disableTeacherAccount(name);
        setTeacherAccounts(repo.getTeacherDirectory());
        setToast({ text: accountDisabled ? "تم حذف المدرس من النظام وإيقاف دخوله. سجلاته التاريخية محفوظة." : "تم حذف اسم المدرس من القوائم مع حفظ سجلاته التاريخية.", tone: "success" });
      } else {
        currentData.current = next;
        setData(next);
        persistLocal(next);
        setToast({ text: "المعاينة فقط: تم إخفاء المدرس محليًا ولم يتغير Firebase.", tone: "info" });
      }
      return true;
    } catch (removeError) {
      console.error("Teacher removal failed", removeError);
      throw removeError;
    } finally { setSaving(false); }
  }, [persistLocal, profile]);

  const setAttendance = useCallback((date: string, gid: string, mid: string, status: AttendanceStatus, teacher: string) => {
    commit((draft) => {
      const index = draft.attendance.findIndex((item) => item.date === date && item.gid === gid && item.mid === mid);
      const next = { id: draft.attendance[index]?.id, date, gid, mid, status, teacher, updatedAt: Date.now() };
      if (index >= 0) draft.attendance[index] = { ...draft.attendance[index], ...next };
      else draft.attendance.push(next);
    }, status ? "تم تحديث الحضور." : "تم مسح علامة الحضور.");
  }, [commit]);

  const login = useCallback(async (email: string, password: string) => {
    if (import.meta.env.DEV) { setError("المعاينة تعمل ببيانات تجريبية ولا تستخدم تسجيل دخول أو بيانات Firebase."); return; }
    setError("");
    try {
      await signInWithEmailAndPassword(auth, email.trim(), password);
      window.location.href = "/system-preview.html";
    } catch (loginError: unknown) {
      console.error("Firebase sign-in error", loginError);
      setError("تعذّر تسجيل الدخول. راجع البريد الإلكتروني وكلمة المرور.");
    }
  }, []);

  const logout = useCallback(async () => {
    if (import.meta.env.DEV) { setToast({ text: "المعاينة لا تسجل الدخول إلى حساب حقيقي.", tone: "info" }); return; }
    rememberCachedProfile(null);
    await signOut(auth);
    window.location.href = "/login.html";
  }, []);

  useEffect(() => {
    if (import.meta.env.DEV) {
      const sample = previewData();
      currentData.current = sample;
      setData(sample);
      const requestedRole = new URLSearchParams(window.location.search).get("role");
      const previewRole = requestedRole === "marketing" ? "marketing" : requestedRole === "marketer" ? "marketer" : "owner";
      setProfile({ uid: `preview-${previewRole}`, email: `preview-${previewRole}@speakozy.test`, role: previewRole, teacherName: "" });
      historyReady.current = true;
      setPhase("ready");
      repository.current = null;
      return undefined;
    }
    let active = true;
    let authResolved = false;
    let authTimer = window.setTimeout(() => {
      if (active && !authResolved) {
        markSyncing(false);
        setError("استغرق التحقق من جلسة Firebase وقتًا أطول من المعتاد. أعد تحميل الصفحة أو سجّل الدخول مرة أخرى.");
        setPhase("error");
      }
    }, AUTH_START_TIMEOUT_MS);
    let dataTimer: number | undefined;
    const unsubscribe = onAuthStateChanged(auth, (user) => {
      authResolved = true;
      window.clearTimeout(authTimer);
      if (dataTimer !== undefined) window.clearTimeout(dataTimer);
      if (!user) {
        loadAttempt.current += 1;
        repository.current?.dispose();
        repository.current = null;
        teacherUnsubscribe.current?.();
        teacherUnsubscribe.current = null;
        attendanceUnsubscribe.current?.();
        attendanceUnsubscribe.current = null;
        clearAttendanceFlush();
        setTeacherAccounts([]);
        setBackups([]);
        setBackupsLoaded(false);
        rememberCachedProfile(null);
        markSyncing(false);
        setProfile(null);
        setPhase("signed-out");
        return;
      }
      let loadFinished = false;
      dataTimer = window.setTimeout(() => {
        if (!active || loadFinished) return;
        loadAttempt.current += 1;
        repository.current?.dispose();
        repository.current = null;
        teacherUnsubscribe.current?.();
        teacherUnsubscribe.current = null;
        attendanceUnsubscribe.current?.();
        attendanceUnsubscribe.current = null;
        clearAttendanceFlush();
        markSyncing(false);
        setError("استغرق تحميل بيانات النظام أكثر من دقيقة. أعد المحاولة، وإذا استمر الخطأ أرسل هذه الرسالة للدعم.");
        setPhase("error");
      }, DATA_LOAD_TIMEOUT_MS);
      void loadUser(user).finally(() => {
        loadFinished = true;
        if (dataTimer !== undefined) window.clearTimeout(dataTimer);
      });
    });
    return () => {
      active = false;
      window.clearTimeout(authTimer);
      if (dataTimer !== undefined) window.clearTimeout(dataTimer);
      loadAttempt.current += 1;
      unsubscribe();
      repository.current?.dispose();
      repository.current = null;
      teacherUnsubscribe.current?.();
      teacherUnsubscribe.current = null;
      attendanceUnsubscribe.current?.();
      attendanceUnsubscribe.current = null;
      clearAttendanceFlush();
    };
  }, [loadUser, clearAttendanceFlush, markSyncing]);

  useEffect(() => {
    if (import.meta.env.DEV || phase !== "error" || !isTransientConnectionError(error)) return undefined;
    const resume = () => { if (auth.currentUser) void loadUser(auth.currentUser); };
    window.addEventListener("online", resume);
    return () => window.removeEventListener("online", resume);
  }, [phase, error, loadUser]);

  useEffect(() => {
    if (phase !== "ready" || syncing || !repository.current) return undefined;
    let pulling = false;
    const pull = async () => {
      if (pulling) return;
      pulling = true;
      try {
        const next = await repository.current?.refresh(currentData.current);
        if (next) {
          const safeNext = canAccessFinance(profile?.role) ? next : { ...next, finance: [] };
          currentData.current = safeNext;
          setData(safeNext);
          scheduleDeferredPersist(safeNext, false);
        }
      } catch (pollError) { console.warn("Speakozy poll failed", pollError); }
      finally { pulling = false; }
    };
    // Every pull downloads the whole academy file, so a tab in the background waits and catches up when it is opened again.
    const timer = window.setInterval(() => { if (!document.hidden) void pull(); }, profile?.role === "teacher" ? 15000 : 20000);
    const onVisible = () => { if (!document.hidden) void pull(); };
    document.addEventListener("visibilitychange", onVisible);
    return () => { window.clearInterval(timer); document.removeEventListener("visibilitychange", onVisible); };
  }, [phase, syncing, profile?.role, scheduleDeferredPersist]);

  useEffect(() => {
    if (import.meta.env.DEV || phase !== "ready" || syncing || !profile || !["owner", "admin"].includes(profile.role)) return undefined;
    const syncFormerCustomers = () => {
      // Dry run first on a shallow copy (the helper only appends to `m`), so the minute-by-minute
      // check doesn't deep-copy all academy data when there is nothing to add — which is almost always.
      const current = currentData.current;
      if (!addAutomaticFormerCustomerCopies({ ...current, m: [...current.m] })) return;
      const next = clone(current);
      const added = addAutomaticFormerCustomerCopies(next);
      if (!added) return;
      ensureStudentCodes(next);
      currentData.current = next;
      setData(next);
      persistLocal(next);
      enqueueSave(next);
      setToast({ text: `أُضيفت ${added} نسخة تلقائية إلى «عملاء قدام» مع بقاء الطلاب في جروباتهم.`, tone: "success" });
    };
    syncFormerCustomers();
    const timer = window.setInterval(syncFormerCustomers, 60_000);
    return () => window.clearInterval(timer);
  }, [phase, syncing, profile?.role, data, enqueueSave, persistLocal]);

  const api = useMemo(() => ({ phase, syncing, profile, data, saving, toast, error, commit, setAttendance, login, logout, retryConnection, setToast, undo, redo, canUndo: undoStack.current.length > 0, canRedo: redoStack.current.length > 0, backups, backupsLoading, refreshBackups, loadBackups, deleteAllBackups, refreshMarketingProjection, deleteTeacherFromSystem, createAccount, listPendingAccounts, decidePendingAccount, listAccounts, setAccountRole, signUp, teacherAccounts }), [phase, syncing, profile, data, saving, toast, error, commit, setAttendance, login, logout, retryConnection, undo, redo, backups, backupsLoading, refreshBackups, loadBackups, deleteAllBackups, refreshMarketingProjection, deleteTeacherFromSystem, createAccount, listPendingAccounts, decidePendingAccount, listAccounts, setAccountRole, signUp, teacherAccounts]);
  return api;
}
