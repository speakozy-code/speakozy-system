import { createUserWithEmailAndPassword, getAuth, signOut, type User } from "firebase/auth";
import { getFirestore } from "firebase/firestore";
import { getApps, initializeApp } from "firebase/app";
import { addDoc, collection, deleteDoc, doc, getDoc, getDocs, limit, onSnapshot, orderBy, query, setDoc, where } from "firebase/firestore";
import { EMPTY_DATA, type AcademyData, type AttendanceRecord, type Profile, type Role, type TeacherAccount } from "../domain/types";
import { canAccessFinance, isMarketingRole, passwordStrengthError } from "../domain/permissions";
import { attendanceKey, isEnrolledStudent, normalise, toIsoDate } from "../domain/utils";
import { mergeAttendanceRecords, sameAttendanceRecord, type AttendanceDelta } from "../domain/attendance-deltas";
import { attendanceDocumentId } from "./attendance-sync";
import { firestore } from "./firebase";
import { firebaseConfig } from "./firebase-config";

interface HubDocument { d?: string; updatedAt?: number; by?: string; n?: number }
interface UserDocument { role?: string; teacherName?: string; email?: string; disabledAt?: number }
interface TeacherDocument { d?: string; gids?: string[]; updatedAt?: number }
interface AttendanceDocument { date?: string; gid?: string; mid?: string; status?: string; teacher?: string; teacherUid?: string; updatedAt?: number }
interface BackupDocument { d?: string; day?: string; createdAt?: number; by?: string; count?: number }
export interface PendingAccount { uid: string; email: string; name: string; requestedAt: number }
export interface AccountRow { uid: string; email: string; name: string; role: string; teacherName: string; isMe: boolean }
export interface CloudBackup { id: string; kind: "main" | "finance"; data: string; day: string; createdAt: number; by: string }

const clone = <T,>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
/** Must match firestore.rules: backups can only be deleted once they are older than 10 days. */
const BACKUP_DELETE_MIN_AGE_MS = 10 * 24 * 60 * 60 * 1000;
// Week starts Saturday (Egypt convention): Sat=0 days back, Sun=1, Mon=2 ... Fri=6.
const weekStartIso = (date: Date): string => {
  const start = new Date(date);
  start.setDate(start.getDate() - ((start.getDay() + 1) % 7));
  return toIsoDate(start);
};
const toData = (raw?: Partial<AcademyData>): AcademyData => ({
  ...clone(EMPTY_DATA),
  ...(raw ?? {}),
  r: Array.isArray(raw?.r) ? raw.r : [],
  g: Array.isArray(raw?.g) ? raw.g : [],
  m: Array.isArray(raw?.m) ? raw.m : [],
  l: Array.isArray(raw?.l) ? raw.l : [],
  attendance: Array.isArray(raw?.attendance) ? raw.attendance : [],
  teacherAbsences: Array.isArray(raw?.teacherAbsences) ? raw.teacherAbsences : [],
  finance: Array.isArray(raw?.finance) ? raw.finance : [],
  teacherHours: Array.isArray(raw?.teacherHours) ? raw.teacherHours : [],
  scripts: Array.isArray(raw?.scripts) ? raw.scripts : [],
  forming: Array.isArray(raw?.forming) ? raw.forming : [],
  cur: String(raw?.cur ?? "")
});

function parseData(value?: string): AcademyData {
  try { return toData(value ? JSON.parse(value) as Partial<AcademyData> : undefined); }
  catch { return clone(EMPTY_DATA); }
}

function parseFinance(value?: string): AcademyData["finance"] {
  try {
    const parsed = JSON.parse(value ?? "[]") as AcademyData["finance"] | { finance?: AcademyData["finance"] };
    if (Array.isArray(parsed)) return parsed;
    return Array.isArray(parsed.finance) ? parsed.finance : [];
  } catch { return []; }
}

function attendanceRecord(id: string, value: unknown): AttendanceRecord | null {
  const row = value as AttendanceDocument;
  if (!row.date || !row.gid || !row.mid) return null;
  return {
    id, date: row.date, gid: row.gid, mid: row.mid,
    status: (row.status ?? "") as AttendanceRecord["status"],
    teacher: row.teacher ?? "", teacherUid: row.teacherUid ?? "", updatedAt: Number(row.updatedAt ?? 0)
  };
}

function marketingProjection(data: AcademyData): AcademyData {
  return toData({
    r: data.r.filter((row) => !row.x).map(({ id, n }) => ({ id, n })),
    g: data.g.filter((row) => !row.x).map(({ id, r, p, lv, s }) => ({ id, r, p, lv, s })),
    m: data.m.filter((row) => !row.x && isEnrolledStudent(row)).map((row) => ({
      id: row.id, profileId: row.profileId || row.id, g: row.g, r: row.r, n: row.n,
      kind: row.kind, nw: row.nw, source: row.source, sourceOther: row.sourceOther,
      subscriptionSource: row.subscriptionSource || row.source,
      subscriptionSourceOther: row.subscriptionSourceOther || row.sourceOther,
      subscriptionClass: row.subscriptionClass || ((row.kind === "new" || (!row.kind && row.nw)) ? "new" : "renewal"),
      ren: row.ren, formerAt: row.formerAt,
      ...((row.subscriptionClass === "new") || (!row.subscriptionClass && (row.kind === "new" || (!row.kind && row.nw))) ? { amount: Number(row.amount ?? 0) } : {})
    })),
    l: [], cur: data.cur, attendance: [], teacherAbsences: [], finance: [], teacherHours: []
  });
}

function mergeCollection<T extends { id: string }>(local: T[], remote: T[], base?: T[]): T[] {
  const values = new Map(local.map((item) => [item.id, item]));
  const localById = new Map(local.map((item) => [item.id, item]));
  const baseById = new Map((base ?? []).map((item) => [item.id, item]));
  remote.forEach((item) => {
    const current = localById.get(item.id);
    const prior = baseById.get(item.id);
    if (!current) { values.set(item.id, item); return; }
    if (!prior) return;
    const currentFields = current as Record<string, unknown>;
    const remoteFields = item as Record<string, unknown>;
    const priorFields = prior as Record<string, unknown>;
    Object.keys(remoteFields).forEach((field) => {
      if (JSON.stringify(currentFields[field]) === JSON.stringify(priorFields[field]) && JSON.stringify(remoteFields[field]) !== JSON.stringify(priorFields[field])) currentFields[field] = remoteFields[field];
    });
  });
  return [...values.values()];
}

export function mergeRemote(local: AcademyData, remote: AcademyData, base?: AcademyData): AcademyData {
  const next = clone(local);
  next.r = mergeCollection(next.r, remote.r, base?.r);
  next.g = mergeCollection(next.g, remote.g, base?.g);
  next.m = mergeCollection(next.m, remote.m, base?.m);
  next.l = mergeCollection(next.l, remote.l, base?.l);
  next.scripts = mergeCollection(next.scripts ?? [], remote.scripts ?? [], base?.scripts ?? []);
  next.forming = mergeCollection(next.forming ?? [], remote.forming ?? [], base?.forming ?? []);
  next.attendance = mergeAttendanceRecords(next.attendance, remote.attendance, base?.attendance);
  if (base && next.cur === base.cur && remote.cur !== base.cur) next.cur = remote.cur;
  else if (!next.cur && remote.cur) next.cur = remote.cur;
  if (base && next.lb === base.lb && remote.lb !== base.lb) next.lb = remote.lb;
  else if (!next.lb && remote.lb) next.lb = remote.lb;
  next.teacherAbsences = mergeCollection(next.teacherAbsences as { id: string }[], remote.teacherAbsences as { id: string }[], base?.teacherAbsences as { id: string }[] | undefined);
  next.teacherHours = mergeCollection(next.teacherHours.map((row) => ({ ...row, id: normalise(row.name) })), remote.teacherHours.map((row) => ({ ...row, id: normalise(row.name) })), base?.teacherHours.map((row) => ({ ...row, id: normalise(row.name) }))).map(({ id: _id, ...row }) => row);
  return toData(next);
}

export class CloudRepository {
  readonly user: User;
  profile!: Profile;
  private attendanceMirror = new Map<string, AttendanceRecord>();
  private attendanceKeyByDocumentId = new Map<string, string>();
  private pendingAttendance = new Map<string, { revision: number; record: AttendanceRecord | null }>();
  private attendanceRevision = 0;
  private attendanceSyncReady = false;
  private attendanceReadyPromise: Promise<void> | null = null;
  private resolveAttendanceReady: (() => void) | null = null;
  private rejectAttendanceReady: ((error: unknown) => void) | null = null;
  private attendanceUnsubscribe: (() => void) | null = null;
  private attendanceObserver: ((changes: AttendanceDelta[]) => void) | null = null;
  private pendingAttendanceBatches: AttendanceDelta[][] = [];
  private teacherProjectionSignatures = new Map<string, string>();
  private baseData: AcademyData | null = null;
  private lastMain = 0;
  private lastFinance = 0;
  private lastTeacher = 0;
  private lastBackupAttemptDay = "";
  private teacherProjectionSyncPending = true;
  private teacherDirectory: TeacherAccount[] = [];

  constructor(user: User) { this.user = user; }

  dispose(): void {
    this.attendanceUnsubscribe?.();
    this.attendanceUnsubscribe = null;
    this.attendanceObserver = null;
    this.attendanceMirror.clear();
    this.attendanceKeyByDocumentId.clear();
    this.pendingAttendanceBatches = [];
    this.rejectAttendanceReady?.(new Error("Attendance listener disposed"));
    this.rejectAttendanceReady = null;
    this.resolveAttendanceReady = null;
    this.attendanceReadyPromise = null;
  }

  recordAttendanceIntent(before: AttendanceRecord[], after: AttendanceRecord[]): void {
    const prior = new Map(before.map((record) => [attendanceKey(record), record]));
    const next = new Map(after.map((record) => [attendanceKey(record), record]));
    const keys = new Set([...prior.keys(), ...next.keys()]);
    keys.forEach((key) => {
      const oldRecord = prior.get(key);
      const newRecord = next.get(key);
      if (sameAttendanceRecord(oldRecord, newRecord)) return;
      this.pendingAttendance.set(key, { revision: ++this.attendanceRevision, record: newRecord ?? null });
    });
  }

  watchAttendance(onChange: (changes: AttendanceDelta[]) => void): () => void {
    this.attendanceObserver = onChange;
    this.pendingAttendanceBatches.splice(0).forEach((batch) => this.deliverAttendanceChanges(batch));
    return () => { if (this.attendanceObserver === onChange) this.attendanceObserver = null; };
  }

  private deliverAttendanceChanges(changes: AttendanceDelta[]): void {
    const filtered = changes.filter(({ record }) => !this.pendingAttendance.has(attendanceKey(record)));
    if (!filtered.length) return;
    if (this.attendanceObserver) this.attendanceObserver(filtered);
    else this.pendingAttendanceBatches.push(filtered);
  }

  /**
   * `expectedRole` (the role this device saw last time) only starts the big downloads earlier, side by side
   * with the role check. The role document read here still decides everything.
   */
  async load(expectedRole?: Role): Promise<{ profile: Profile; data: AcademyData }> {
    const early = (id: "main" | "finance") => { const pending = getDoc(doc(firestore, "hub", id)); pending.catch(() => undefined); return pending; };
    const earlyMain = expectedRole === "owner" || expectedRole === "admin" ? early("main") : null;
    const earlyFinance = expectedRole === "owner" ? early("finance") : null;
    const userSnapshot = await getDoc(doc(firestore, "users", this.user.uid));
    const userDocument = (userSnapshot.data() ?? {}) as UserDocument;
    if (userDocument.role === "disabled" || userDocument.disabledAt) throw new Error("تم إيقاف هذا الحساب من النظام. تواصل مع مالك الأكاديمية إذا كنت تعتقد أن هذا بالخطأ.");
    if (userDocument.role === "pending") throw new Error("طلب الحساب بتاعك لسه مستني موافقة المالك. هيتفعّل أول ما يوافق عليه.");
    if (userDocument.role === "teacher") {
      this.profile = { uid: this.user.uid, email: this.user.email ?? "", role: "teacher", teacherName: userDocument.teacherName ?? "" };
      const data = await this.loadTeacher();
      return { profile: this.profile, data };
    }
    if (isMarketingRole(userDocument.role)) {
      const projectionSnapshot = await getDoc(doc(firestore, "hub", "marketing"));
      if (!projectionSnapshot.exists()) throw new Error("إحصائيات التسويق لم تُجهز بعد من حساب المالك.");
      this.profile = { uid: this.user.uid, email: this.user.email ?? "", role: userDocument.role, teacherName: "" };
      const projectionDocument = projectionSnapshot.data() as HubDocument;
      this.lastMain = Number(projectionDocument.updatedAt ?? 0);
      const data = parseData(projectionDocument.d);
      data.finance = [];
      this.baseData = clone(data);
      return { profile: this.profile, data };
    }
    const mainSnapshot = await (earlyMain ?? getDoc(doc(firestore, "hub", "main")));
    if (!mainSnapshot.exists()) throw new Error("الحساب غير مفعّل على النظام. تواصل مع المالك.");
    const mainDocument = mainSnapshot.data() as HubDocument;
    this.lastMain = Number(mainDocument.updatedAt ?? 0);
    // Prefer an explicit existing user role. Older owner accounts may have no
    // role field, so retain the legacy finance-read probe as a compatibility fallback.
    let role: Role = userDocument.role === "owner" ? "owner" : userDocument.role === "admin" ? "admin" : "admin";
    let finance: AcademyData["finance"] = [];
    this.lastFinance = 0;
    if (userDocument.role !== "admin") {
      try {
        const financeSnapshot = await (earlyFinance ?? getDoc(doc(firestore, "hub", "finance")));
        const financeDocument = financeSnapshot.data() as HubDocument | undefined;
        this.lastFinance = Number(financeDocument?.updatedAt ?? 0);
        if (financeDocument?.d) finance = parseFinance(financeDocument.d);
        // Preserve the finance-read probe only for legacy accounts without an explicit role.
        if (userDocument.role !== "owner") role = "owner";
      } catch {
        // An explicit owner record remains owner, but receives no finance data if read is denied.
        if (role !== "owner") role = "admin";
      }
    }
    this.profile = { uid: this.user.uid, email: this.user.email ?? "", role, teacherName: "" };
    const data = parseData(mainDocument.d);
    data.finance = finance;
    this.baseData = clone(data);
    void this.reconcileAllAttendance(data).catch((error: unknown) => console.warn("Attendance reconciliation deferred", error));
    if (!import.meta.env.DEV) {
      void this.ensureDailyBackups(data);
    }
    return { profile: this.profile, data };
  }

  /** Owner-only: create a Firebase login and its role document. Uses a second app instance so the owner stays signed in. */
  async createAccount(input: { email: string; password: string; role: "admin" | "teacher" | "marketer"; teacherName?: string }): Promise<string> {
    if (this.profile.role !== "owner") throw new Error("إنشاء الحسابات متاح للمالك فقط.");
    const email = input.email.trim();
    const teacherName = (input.teacherName ?? "").trim();
    if (input.role === "teacher" && !teacherName) throw new Error("اكتب اسم المدرس زي ما هو مكتوب في الجروبات.");
    const passwordError = passwordStrengthError(input.password);
    if (passwordError) throw new Error(passwordError);
    const secondary = getApps().find((app) => app.name === "account-creator") ?? initializeApp(firebaseConfig, "account-creator");
    const secondaryAuth = getAuth(secondary);
    let uid = "";
    try {
      uid = (await createUserWithEmailAndPassword(secondaryAuth, email, input.password)).user.uid;
    } finally {
      await signOut(secondaryAuth).catch(() => undefined);
    }
    await setDoc(doc(firestore, "users", uid), input.role === "teacher" ? { role: "teacher", teacherName, email } : { role: input.role, email });
    if (input.role === "teacher") await setDoc(doc(firestore, "teachers", uid), { d: JSON.stringify(EMPTY_DATA), gids: [], updatedAt: Date.now() });
    return uid;
  }

  /** Owner-only: sign-up requests waiting for approval. */
  async listPendingAccounts(): Promise<PendingAccount[]> {
    if (this.profile.role !== "owner") return [];
    const snapshot = await getDocs(query(collection(firestore, "users"), where("role", "==", "pending")));
    return snapshot.docs.map((item) => { const value = item.data() as { email?: string; name?: string; requestedAt?: number }; return { uid: item.id, email: value.email ?? "", name: value.name ?? "", requestedAt: Number(value.requestedAt ?? 0) }; })
      .sort((a, b) => b.requestedAt - a.requestedAt);
  }

  /** Owner-only: approve a pending request with a role, or reject it. */
  async decidePendingAccount(account: PendingAccount, decision: { role: "admin" | "teacher" | "marketer"; teacherName?: string } | null): Promise<void> {
    if (this.profile.role !== "owner") throw new Error("الموافقة على الحسابات متاحة للمالك فقط.");
    if (!decision) { await setDoc(doc(firestore, "users", account.uid), { role: "disabled", email: account.email, name: account.name, disabledAt: Date.now() }); return; }
    const teacherName = (decision.teacherName ?? "").trim();
    if (decision.role === "teacher" && !teacherName) throw new Error("اكتب اسم المدرس زي ما هو مكتوب في الجروبات.");
    await setDoc(doc(firestore, "users", account.uid), decision.role === "teacher" ? { role: "teacher", teacherName, email: account.email, name: account.name } : { role: decision.role, email: account.email, name: account.name });
    if (decision.role === "teacher") await setDoc(doc(firestore, "teachers", account.uid), { d: JSON.stringify(EMPTY_DATA), gids: [], updatedAt: Date.now() });
  }

  /** Owner-only: every account that can sign in (or was stopped), except requests still waiting. */
  async listAccounts(): Promise<AccountRow[]> {
    if (this.profile.role !== "owner") return [];
    const snapshot = await getDocs(collection(firestore, "users"));
    return snapshot.docs.map((item) => {
      const value = item.data() as UserDocument & { name?: string };
      return { uid: item.id, email: value.email ?? "", name: value.name ?? "", role: value.role ?? "", teacherName: value.teacherName ?? "", isMe: item.id === this.user.uid };
    }).filter((row) => row.role !== "pending");
  }

  /** Owner-only: change an account's role, or stop it ("disabled"). A stopped teacher loses his groups copy too. */
  async setAccountRole(account: AccountRow, role: "admin" | "teacher" | "marketer" | "disabled", teacherNameInput?: string): Promise<void> {
    if (this.profile.role !== "owner") throw new Error("تعديل الحسابات متاح للمالك فقط.");
    if (account.uid === this.user.uid) throw new Error("مينفعش تغيّر دور حسابك أنت.");
    const teacherName = (teacherNameInput ?? account.teacherName ?? "").trim();
    if (role === "teacher" && !teacherName) throw new Error("اكتب اسم المدرس زي ما هو مكتوب في الجروبات.");
    const base = { email: account.email, name: account.name };
    if (role === "disabled") {
      await setDoc(doc(firestore, "users", account.uid), { ...base, role: "disabled", teacherName: account.teacherName, disabledAt: Date.now() });
      if (account.role === "teacher") await setDoc(doc(firestore, "teachers", account.uid), { d: JSON.stringify(EMPTY_DATA), gids: [], updatedAt: Date.now() });
      return;
    }
    await setDoc(doc(firestore, "users", account.uid), role === "teacher" ? { ...base, role, teacherName } : { ...base, role });
    if (role === "teacher") await setDoc(doc(firestore, "teachers", account.uid), { d: JSON.stringify(EMPTY_DATA), gids: [], updatedAt: Date.now() });
    else if (account.role === "teacher") await setDoc(doc(firestore, "teachers", account.uid), { d: JSON.stringify(EMPTY_DATA), gids: [], updatedAt: Date.now() });
  }

  getTeacherDirectory(): TeacherAccount[] { return [...this.teacherDirectory]; }

  async disableTeacherAccount(name: string): Promise<boolean> {
    if (this.profile.role !== "owner") throw new Error("حذف حساب المدرس متاح للمالك فقط.");
    const account = this.teacherDirectory.find((item) => normalise(item.name) === normalise(name));
    if (!account) return false;
    const disabledAt = Date.now();
    await setDoc(doc(firestore, "teachers", account.uid), {
      d: JSON.stringify(EMPTY_DATA), gids: [], updatedAt: disabledAt
    });
    await setDoc(doc(firestore, "users", account.uid), {
      role: "disabled", teacherName: account.name, email: account.email, disabledAt
    }, { merge: true });
    this.teacherDirectory = this.teacherDirectory.filter((item) => item.uid !== account.uid);
    return true;
  }

  watchTeacherAccounts(getCurrentData: () => AcademyData, onDirectory?: (accounts: TeacherAccount[]) => void): () => void {
    if (import.meta.env.DEV || this.profile.role === "teacher" || isMarketingRole(this.profile.role)) return () => undefined;
    return onSnapshot(collection(firestore, "users"), (snapshot) => {
      this.teacherDirectory = snapshot.docs.flatMap((userSnapshot) => {
        const userDocument = userSnapshot.data() as UserDocument;
        return userDocument.role === "teacher" && userDocument.teacherName?.trim() ? [{ uid: userSnapshot.id, name: userDocument.teacherName.trim(), email: userDocument.email ?? "" }] : [];
      });
      onDirectory?.(this.getTeacherDirectory());
      void this.publishTeachers(getCurrentData()).catch((error: unknown) => console.warn("Teacher account sync deferred", error));
    }, (error) => console.warn("Teacher account listener unavailable", error));
  }

  private async loadTeacher(): Promise<AcademyData> {
    const teacherSnapshot = await getDoc(doc(firestore, "teachers", this.user.uid));
    const teacherDocument = (teacherSnapshot.data() ?? {}) as TeacherDocument;
    this.lastTeacher = Number(teacherDocument.updatedAt ?? 0);
    const data = parseData(teacherDocument.d);
    data.l = [];
    data.finance = [];
    void this.reconcileTeacherAttendance(data).catch((error: unknown) => console.warn("Attendance reconciliation deferred", error));
    this.baseData = clone(data);
    return data;
  }

  async refresh(current: AcademyData): Promise<AcademyData | null> {
    if (isMarketingRole(this.profile.role)) {
      const snapshot = await getDoc(doc(firestore, "hub", "marketing"));
      const marketingDocument = snapshot.data() as HubDocument | undefined;
      if (!marketingDocument?.d) return null;
      const updatedAt = Number(marketingDocument.updatedAt ?? 0);
      if (updatedAt === this.lastMain) return null;
      this.lastMain = updatedAt;
      const next = parseData(marketingDocument.d);
      next.finance = [];
      return next;
    }
    if (this.profile.role === "teacher") {
      const teacherSnapshot = await getDoc(doc(firestore, "teachers", this.user.uid));
      const teacherDocument = (teacherSnapshot.data() ?? {}) as TeacherDocument;
      let next = current;
      if (Number(teacherDocument.updatedAt ?? 0) > this.lastTeacher && teacherDocument.d) {
        this.lastTeacher = Number(teacherDocument.updatedAt ?? 0);
        const remote = parseData(teacherDocument.d);
        remote.attendance = current.attendance;
        next = { ...current, r: remote.r, g: remote.g, m: remote.m, cur: remote.cur, teacherHours: remote.teacherHours };
      }
      return next !== current ? toData(next) : null;
    }
    const financeRead = canAccessFinance(this.profile.role) ? getDoc(doc(firestore, "hub", "finance")) : Promise.resolve(null);
    const [mainSnapshot, financeSnapshot] = await Promise.all([getDoc(doc(firestore, "hub", "main")), financeRead]);
    const mainDocument = (mainSnapshot.data() ?? {}) as HubDocument;
    if (!mainDocument.d) return null;
    const mainUpdatedAt = Number(mainDocument.updatedAt ?? 0);
    const financeDocument = financeSnapshot?.data() as HubDocument | undefined;
    const financeUpdatedAt = Number(financeDocument?.updatedAt ?? 0);
    const mainChanged = mainUpdatedAt !== this.lastMain;
    const financeChanged = Boolean(financeSnapshot) && financeUpdatedAt !== this.lastFinance;
    if (!mainChanged && !financeChanged) {
      if (!import.meta.env.DEV) {
        void this.ensureDailyBackups(current);
        if (this.teacherProjectionSyncPending) void this.publishTeachers(current);
      }
      return null;
    }
    const remote = parseData(mainDocument.d);
    if (financeSnapshot) {
      if (financeDocument?.d) remote.finance = parseFinance(financeDocument.d);
    } else remote.finance = [];
    const next = mergeRemote(current, remote, this.baseData ?? remote);
    if (!canAccessFinance(this.profile.role)) next.finance = [];
    this.baseData = clone(remote);
    this.lastMain = mainUpdatedAt;
    if (financeSnapshot) this.lastFinance = financeUpdatedAt;
    if (!import.meta.env.DEV) void this.ensureDailyBackups(next);
    if (!import.meta.env.DEV && mainChanged) void this.publishTeachers(next);
    return JSON.stringify(next) !== JSON.stringify(current) ? next : null;
  }

  async listBackups(): Promise<CloudBackup[]> {
    if (import.meta.env.DEV || this.profile.role === "teacher" || isMarketingRole(this.profile.role)) return [];
    const mainSnapshots = await getDocs(query(collection(firestore, "hubBackups"), orderBy("createdAt", "desc"), limit(30)));
    const backups: CloudBackup[] = mainSnapshots.docs.map((snapshot) => {
      const value = snapshot.data() as BackupDocument;
      const raw = value.d ?? "";
      const backupData = canAccessFinance(this.profile.role) ? raw : JSON.stringify({ ...parseData(raw), finance: [] });
      return { id: snapshot.id, kind: "main", data: backupData, day: value.day ?? "", createdAt: Number(value.createdAt ?? 0), by: value.by ?? "" };
    });
    if (this.profile.role === "owner") {
      const financeSnapshots = await getDocs(query(collection(firestore, "finBackups"), orderBy("createdAt", "desc"), limit(30)));
      financeSnapshots.docs.forEach((snapshot) => {
        const value = snapshot.data() as BackupDocument;
        backups.push({ id: snapshot.id, kind: "finance", data: value.d ?? "[]", day: value.day ?? "", createdAt: Number(value.createdAt ?? 0), by: value.by ?? "" });
      });
    }
    return backups.sort((a, b) => b.createdAt - a.createdAt).slice(0, 40);
  }

  private async ensureDailyBackups(data: AcademyData): Promise<void> {
    if (import.meta.env.DEV || this.profile.role === "teacher") return;
    const day = weekStartIso(new Date());
    if (this.lastBackupAttemptDay === day) return;
    this.lastBackupAttemptDay = day;
    try {
      const existingMain = await getDocs(query(collection(firestore, "hubBackups"), where("day", "==", day), limit(1)));
      if (existingMain.empty) {
        const main = clone(data);
        delete (main as Partial<AcademyData>).finance;
        await addDoc(collection(firestore, "hubBackups"), { d: JSON.stringify(main), day, createdAt: Date.now(), by: this.profile.email, count: main.r.length + main.g.length + main.m.length + main.l.length });
      }
      if (this.profile.role === "owner") {
        const existingFinance = await getDocs(query(collection(firestore, "finBackups"), where("day", "==", day), limit(1)));
        if (existingFinance.empty) await addDoc(collection(firestore, "finBackups"), { d: JSON.stringify(data.finance), day, createdAt: Date.now(), by: this.profile.email, count: data.finance.length });
      }
    } catch (error) {
      this.lastBackupAttemptDay = "";
      console.warn("Weekly backup skipped; original application data remains unchanged", error);
    }
  }

  /**
   * Owner-only cleanup: permanently deletes cloud backups (main + finance) older than 10 days.
   * Matches the Firestore rule, which only lets the owner delete backups older than 10 days,
   * so the most recent weekly backup is always kept.
   */
  async deleteAllBackups(): Promise<number> {
    if (import.meta.env.DEV || this.profile.role !== "owner") return 0;
    // One hour of margin so a clock difference with the server can't make a delete hit the rule's boundary.
    const cutoff = Date.now() - BACKUP_DELETE_MIN_AGE_MS - 60 * 60 * 1000;
    let deleted = 0;
    for (const collectionName of ["hubBackups", "finBackups"] as const) {
      // Delete in pages until nothing old is left; the page cap keeps a misbehaving delete from looping forever.
      for (let page = 0; page < 50; page += 1) {
        const snapshot = await getDocs(query(collection(firestore, collectionName), where("createdAt", "<", cutoff), limit(400)));
        if (snapshot.empty) break;
        await Promise.all(snapshot.docs.map((docSnapshot) => deleteDoc(doc(firestore, collectionName, docSnapshot.id))));
        deleted += snapshot.size;
      }
    }
    return deleted;
  }

  async save(data: AcademyData): Promise<"saved" | "preview"> {
    if (import.meta.env.DEV) return "preview";
    if (isMarketingRole(this.profile.role)) throw new Error("حساب المسوّق للعرض فقط.");
    if (this.profile.role === "teacher") {
      const teacherData = clone(data);
      this.applyPendingAttendance(teacherData);
      await this.syncTeacherAttendance(teacherData);
      return "saved";
    }
    const clean = clone(data);
    this.applyPendingAttendance(clean);
    if (!canAccessFinance(this.profile.role)) clean.finance = [];
    const finance = clean.finance;
    delete (clean as Partial<AcademyData>).finance;
    const updatedAt = Date.now();
    await setDoc(doc(firestore, "hub", "main"), {
      d: JSON.stringify(clean), updatedAt, by: this.profile.email,
      n: clean.r.length + clean.g.length + clean.m.length + clean.l.length
    });
    this.lastMain = updatedAt;
    if (canAccessFinance(this.profile.role)) {
      await setDoc(doc(firestore, "hub", "finance"), { d: JSON.stringify(finance), updatedAt });
      this.lastFinance = updatedAt;
    }
    await this.syncCentralAttendance(clean);
    await this.publishTeachers(data);
    try { await this.refreshMarketingProjection(data); }
    catch (error) { console.warn("Marketing statistics projection was not updated", error); }
    this.baseData = clone({ ...clean, finance: canAccessFinance(this.profile.role) ? finance : [] });
    return "saved";
  }

  async refreshMarketingProjection(data: AcademyData): Promise<void> {
    if (import.meta.env.DEV) return;
    if (this.profile.role !== "owner" && this.profile.role !== "admin") throw new Error("تحديث إحصائيات التسويق متاح للمالك أو الأدمن فقط.");
    await setDoc(doc(firestore, "hub", "marketing"), { d: JSON.stringify(marketingProjection(data)), updatedAt: Date.now() });
  }

  private applyPendingAttendance(data: AcademyData): void {
    const rows = new Map(data.attendance.map((record) => [attendanceKey(record), record]));
    this.pendingAttendance.forEach(({ record }, key) => {
      if (record) rows.set(key, record);
      else rows.delete(key);
    });
    data.attendance = [...rows.values()];
  }

  private async reconcileAllAttendance(data: AcademyData): Promise<void> {
    await this.startAttendanceListener(data, false);
  }

  private async reconcileTeacherAttendance(data: AcademyData): Promise<void> {
    await this.startAttendanceListener(data, true);
  }

  private async startAttendanceListener(data: AcademyData, teacherOnly: boolean): Promise<void> {
    if (this.attendanceUnsubscribe) return;
    this.attendanceReadyPromise = new Promise<void>((resolve, reject) => {
      this.resolveAttendanceReady = resolve;
      this.rejectAttendanceReady = reject;
    });
    const source = teacherOnly
      ? query(collection(firestore, "attendance"), where("teacherUid", "==", this.user.uid))
      : collection(firestore, "attendance");
    this.attendanceUnsubscribe = onSnapshot(source, (snapshot) => {
      if (!this.attendanceSyncReady) {
        const nextMirror = new Map<string, AttendanceRecord>();
        const documentKeys = new Map<string, string>();
        snapshot.forEach((entry) => {
          const record = attendanceRecord(entry.id, entry.data());
          if (!record) return;
          const key = attendanceKey(record);
          nextMirror.set(key, record);
          documentKeys.set(entry.id, key);
        });
        this.attendanceMirror = nextMirror;
        this.attendanceKeyByDocumentId = documentKeys;
        const merged = mergeAttendanceRecords(data.attendance, [...nextMirror.values()], data.attendance);
        const mergedKeys = new Set(merged.map((record) => attendanceKey(record)));
        const initialChanges: AttendanceDelta[] = merged.map((record) => ({ type: "upsert", record }));
        data.attendance.forEach((record) => {
          if (!mergedKeys.has(attendanceKey(record))) initialChanges.push({ type: "remove", record });
        });
        this.attendanceSyncReady = true;
        this.resolveAttendanceReady?.();
        this.resolveAttendanceReady = null;
        this.rejectAttendanceReady = null;
        this.deliverAttendanceChanges(initialChanges);
        return;
      }
      const changes: AttendanceDelta[] = [];
      snapshot.docChanges().forEach((change) => {
        const documentId = change.doc.id;
        const previousKey = this.attendanceKeyByDocumentId.get(documentId);
        const previous = previousKey ? this.attendanceMirror.get(previousKey) : undefined;
        if (change.type === "removed") {
          if (previous) changes.push({ type: "remove", record: previous });
          if (previousKey) this.attendanceMirror.delete(previousKey);
          this.attendanceKeyByDocumentId.delete(documentId);
          return;
        }
        const record = attendanceRecord(documentId, change.doc.data());
        if (!record) {
          if (previous) changes.push({ type: "remove", record: previous });
          if (previousKey) this.attendanceMirror.delete(previousKey);
          this.attendanceKeyByDocumentId.delete(documentId);
          return;
        }
        const key = attendanceKey(record);
        if (previousKey && previousKey !== key) {
          if (previous) changes.push({ type: "remove", record: previous });
          this.attendanceMirror.delete(previousKey);
        }
        const existing = this.attendanceMirror.get(key);
        if (!sameAttendanceRecord(existing, record)) changes.push({ type: "upsert", record });
        this.attendanceMirror.set(key, record);
        this.attendanceKeyByDocumentId.set(documentId, key);
      });
      this.deliverAttendanceChanges(changes);
    }, (error) => {
      this.rejectAttendanceReady?.(error);
      this.rejectAttendanceReady = null;
      this.resolveAttendanceReady = null;
      console.warn("Attendance listener unavailable", error);
    });
    await this.attendanceReadyPromise;
  }

  private async syncCentralAttendance(data: AcademyData): Promise<void> {
    const groupTeacherIds = await this.teacherGroupMap();
    const revisions = new Map(this.pendingAttendance);
    const writes = data.attendance.map(async (row) => {
      const key = attendanceKey(row);
      const teacherUid = groupTeacherIds.get(row.gid) ?? "";
      const outgoing = { ...row, teacher: row.teacher ?? "", teacherUid, updatedAt: row.updatedAt || Date.now() };
      const previous = this.attendanceMirror.get(key);
      if (!row.status) {
        if (previous) await deleteDoc(doc(firestore, "attendance", attendanceDocumentId(row)));
        this.attendanceMirror.delete(key);
        this.attendanceKeyByDocumentId.delete(attendanceDocumentId(row));
      } else if (!sameAttendanceRecord(previous, outgoing)) {
        const documentId = attendanceDocumentId(row);
        await setDoc(doc(firestore, "attendance", documentId), {
          date: row.date, gid: row.gid, mid: row.mid, status: row.status, teacher: outgoing.teacher,
          teacherUid, updatedAt: outgoing.updatedAt
        });
        this.attendanceMirror.set(key, outgoing);
        this.attendanceKeyByDocumentId.set(documentId, key);
      } else {
        this.attendanceKeyByDocumentId.set(attendanceDocumentId(row), key);
      }
      this.clearSavedAttendanceIntent(key, revisions.get(key), row);
    });
    const removals = [...revisions].filter(([, intent]) => intent.record === null).map(async ([key]) => {
      const [date, gid, mid] = key.split("|");
      if (date && gid && mid) {
        const documentId = attendanceDocumentId({ date, gid, mid });
        await deleteDoc(doc(firestore, "attendance", documentId));
        this.attendanceKeyByDocumentId.delete(documentId);
      }
      this.attendanceMirror.delete(key);
      this.clearSavedAttendanceIntent(key, revisions.get(key), null);
    });
    await Promise.all([...writes, ...removals]);
  }

  private async syncTeacherAttendance(data: AcademyData): Promise<void> {
    const revisions = new Map(this.pendingAttendance);
    const writes = data.attendance.map(async (row) => {
      const key = attendanceKey(row);
      const outgoing = { ...row, teacher: row.teacher ?? this.profile.teacherName, teacherUid: this.user.uid, updatedAt: row.updatedAt || Date.now() };
      const previous = this.attendanceMirror.get(key);
      if (!row.status) {
        if (previous) await deleteDoc(doc(firestore, "attendance", attendanceDocumentId(row)));
        this.attendanceMirror.delete(key);
        this.attendanceKeyByDocumentId.delete(attendanceDocumentId(row));
      } else if (!sameAttendanceRecord(previous, outgoing)) {
        const documentId = attendanceDocumentId(row);
        await setDoc(doc(firestore, "attendance", documentId), {
          date: row.date, gid: row.gid, mid: row.mid, status: row.status,
          teacher: outgoing.teacher, teacherUid: this.user.uid, updatedAt: outgoing.updatedAt
        });
        this.attendanceMirror.set(key, outgoing);
        this.attendanceKeyByDocumentId.set(documentId, key);
      } else {
        this.attendanceKeyByDocumentId.set(attendanceDocumentId(row), key);
      }
      this.clearSavedAttendanceIntent(key, revisions.get(key), row);
    });
    const removals = [...revisions].filter(([, intent]) => intent.record === null).map(async ([key]) => {
      const [date, gid, mid] = key.split("|");
      if (date && gid && mid) {
        const documentId = attendanceDocumentId({ date, gid, mid });
        await deleteDoc(doc(firestore, "attendance", documentId));
        this.attendanceKeyByDocumentId.delete(documentId);
      }
      this.attendanceMirror.delete(key);
      this.clearSavedAttendanceIntent(key, revisions.get(key), null);
    });
    await Promise.all([...writes, ...removals]);
  }

  private clearSavedAttendanceIntent(key: string, saved: { revision: number; record: AttendanceRecord | null } | undefined, record: AttendanceRecord | null): void {
    if (!saved || this.pendingAttendance.get(key)?.revision !== saved.revision) return;
    if (record ? sameAttendanceRecord(saved.record ?? undefined, record) : saved.record === null) this.pendingAttendance.delete(key);
  }

  private async teacherGroupMap(): Promise<Map<string, string>> {
    const result = new Map<string, string>();
    try {
      const snapshots = await getDocs(collection(firestore, "teachers"));
      snapshots.forEach((snapshot) => {
        const teacher = snapshot.data() as TeacherDocument;
        (teacher.gids ?? []).forEach((groupId) => result.set(groupId, snapshot.id));
      });
    } catch { /* attendance remains visible to admin/owner even if teacher projection is pending */ }
    return result;
  }

  private async publishTeachers(data: AcademyData): Promise<void> {
    if (this.profile.role === "teacher") return;
    try {
      const users = await getDocs(collection(firestore, "users"));
      this.teacherDirectory = users.docs.flatMap((userSnapshot) => {
        const userDocument = userSnapshot.data() as UserDocument;
        return userDocument.role === "teacher" && userDocument.teacherName?.trim() ? [{ uid: userSnapshot.id, name: userDocument.teacherName.trim(), email: userDocument.email ?? "" }] : [];
      });
      const liveRounds = data.r.filter((round) => !round.x && !round.pl);
      const allowedRounds = new Set(["pv", ...liveRounds.map((round) => round.id)]);
      const groups = data.g.filter((group) => !group.x && (Boolean(group.p) || allowedRounds.has(group.r)));
      // Teacher projections must preserve enrollment state. If moved/archived flags are
      // stripped, a student removed by the owner reappears in the teacher roster.
      const students = data.m.filter((student) => !student.x && isEnrolledStudent(student)
        && !data.m.some((copy) => !copy.x && copy.movedToTab === "renewals" && copy.copiedFromStudentId === student.id));
      await Promise.all(users.docs.map(async (userSnapshot) => {
        const userDocument = userSnapshot.data() as UserDocument;
        if (userDocument.role !== "teacher" || !userDocument.teacherName) return;
        const assigned = groups.filter((group) => normalise(group.tc) === normalise(userDocument.teacherName));
        const payload: Partial<AcademyData> = {
          r: liveRounds,
          g: assigned,
          m: students.filter((student) => assigned.some((group) => group.id === student.g)).map((student) => ({ id: student.id, g: student.g, n: student.n, lv: student.lv })),
          teacherHours: data.teacherHours.filter((row) => normalise(row.name) === normalise(userDocument.teacherName)),
          cur: allowedRounds.has(data.cur) ? data.cur : (liveRounds[0]?.id ?? "")
        };
        const payloadJson = JSON.stringify(payload);
        const gids = assigned.map((group) => group.id);
        const signature = `${payloadJson}|${gids.join(",")}`;
        if (this.teacherProjectionSignatures.get(userSnapshot.id) === signature) return;
        await setDoc(doc(firestore, "teachers", userSnapshot.id), { d: payloadJson, gids, updatedAt: Date.now() });
        this.teacherProjectionSignatures.set(userSnapshot.id, signature);
      }));
      this.teacherProjectionSyncPending = false;
    } catch (error) {
      this.teacherProjectionSyncPending = true;
      console.warn("Teacher projection publish skipped", error);
    }
  }
}

/** Public sign-up: creates the login on a second app instance and files a "pending" request the owner must approve. */
export async function requestAccount(input: { name: string; email: string; password: string }): Promise<void> {
  const passwordError = passwordStrengthError(input.password);
  if (passwordError) throw new Error(passwordError);
  const secondary = getApps().find((app) => app.name === "account-request") ?? initializeApp(firebaseConfig, "account-request");
  const secondaryAuth = getAuth(secondary);
  try {
    const user = (await createUserWithEmailAndPassword(secondaryAuth, input.email.trim(), input.password)).user;
    await setDoc(doc(getFirestore(secondary), "users", user.uid), { role: "pending", email: input.email.trim(), name: input.name.trim(), requestedAt: Date.now() });
  } finally {
    await signOut(secondaryAuth).catch(() => undefined);
  }
}
