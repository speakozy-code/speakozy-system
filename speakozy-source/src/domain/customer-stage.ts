import type { AcademyData, Lead, Student } from "./types";
import { isGroupOperationalToday } from "./lifecycle";
import { isEnrolledStudent, isRoundActive, leadBucket, live, normalise, isFormingGroup } from "./utils";

/**
 * One place that decides where a customer lives right now.
 *
 * Rule: a person with a live enrollment (a student row in a running round, or an
 * active Private) may appear in exactly one operational place. Finished rounds keep
 * their student rows as history; they never count as "live" and are never removed.
 */
export type PersonRecord = {
  id: string;
  profileId?: string;
  studentCode?: string;
  n?: string;
  ph?: string;
  movedToLeadId?: string;
  movedFromStudentId?: string;
  copiedFromStudentId?: string;
};

export type CustomerStage = "group" | "private" | "next" | "lead" | "former" | "none";

export function studentCodeFor(record: PersonRecord): string {
  const stableId = String(record.profileId || record.movedFromStudentId || record.copiedFromStudentId || record.id);
  return record.studentCode || `SPK-${stableId}`;
}

/**
 * Identity checks compare every lead with every student, so the same few hundred strings are cleaned
 * hundreds of thousands of times per edit. These helpers are pure (same text in, same text out), so the
 * result is remembered per string; the cap only stops the cache from growing forever.
 */
function rememberText(compute: (value: string) => string): (value: string) => string {
  const known = new Map<string, string>();
  return (value) => {
    const hit = known.get(value);
    if (hit !== undefined) return hit;
    const result = compute(value);
    if (known.size >= 20_000) known.clear();
    known.set(value, result);
    return result;
  };
}

const phoneDigits = rememberText((value) => value
  .replace(/[٠-٩۰-۹]/g, (digit) => String("٠١٢٣٤٥٦٧٨٩۰۱۲۳۴۵۶۷۸۹".indexOf(digit) % 10))
  .replace(/\D/g, ""));
const nameKey = rememberText((value) => normalise(value));
const codeKey = rememberText((value) => value.toLocaleUpperCase());

export function personPhone(value?: string): string {
  return phoneDigits(String(value ?? ""));
}

function sharesRecordId(first: PersonRecord, second: PersonRecord): boolean {
  const matches = (id?: string) => Boolean(id) && (id === second.profileId || id === second.id || id === second.movedToLeadId || id === second.movedFromStudentId || id === second.copiedFromStudentId);
  return matches(first.profileId) || matches(first.id) || matches(first.movedToLeadId) || matches(first.movedFromStudentId) || matches(first.copiedFromStudentId);
}

export function samePerson(first: PersonRecord, second: PersonRecord): boolean {
  if (sharesRecordId(first, second)) return true;
  const firstPhone = personPhone(first.ph);
  const secondPhone = personPhone(second.ph);
  if (firstPhone.length >= 8 && secondPhone.length >= 8) return firstPhone.slice(-9) === secondPhone.slice(-9);
  if (firstPhone.length >= 8 || secondPhone.length >= 8) return false;
  const firstName = nameKey(String(first.n ?? ""));
  return Boolean(firstName) && firstName === nameKey(String(second.n ?? ""));
}

export function sameStudentIdentity(first: PersonRecord, second: PersonRecord): boolean {
  if (samePerson(first, second)) return true;
  return codeKey(studentCodeFor(first)) === codeKey(studentCodeFor(second));
}

/** A student row that counts as a current enrollment: not deleted, in a running round (or active Private). */
export function isActiveStudentEnrollment(student: Student, data: AcademyData): boolean {
  if (student.x || !isEnrolledStudent(student)) return false;
  const group = data.g.find((item) => item.id === student.g);
  if (!group || group.x || !isGroupOperationalToday(group)) return false;
  if (group.on === false) return false;
  // Someone placed in a group being gathered has their one live place there.
  if (isFormingGroup(group)) return true;
  return group.p ? true : isRoundActive(data, group.r);
}

/**
 * A student who is really studying now (running group or Private) is never hidden from it;
 * any copy outside (former customers / next round / leads) is the one that gets hidden.
 */
export function isListedInFormerCustomers(student: Student, data: AcademyData): boolean {
  if (isActiveStudentEnrollment(student, data)) return false;
  return data.m.some((copy) => !copy.x && copy.movedToTab === "renewals" && copy.copiedFromStudentId === student.id);
}

/** The students a teacher account receives: the same roster the admin sees in the attendance table. */
export function teacherVisibleStudents(data: AcademyData): Student[] {
  return data.m.filter((student) => !student.x && isEnrolledStudent(student) && !isListedInFormerCustomers(student, data));
}

export function activeEnrollmentsOf(person: PersonRecord, data: AcademyData): Student[] {
  return live(data.m).filter((student) => sameStudentIdentity(person, student) && isActiveStudentEnrollment(student, data));
}

export function hasActiveStudentEnrollment(person: PersonRecord, data: AcademyData): boolean {
  return data.m.some((student) => !student.x && sameStudentIdentity(person, student) && isActiveStudentEnrollment(student, data));
}

export function customerStage(person: PersonRecord, data: AcademyData): CustomerStage {
  const active = activeEnrollmentsOf(person, data)[0];
  if (active) return data.g.find((group) => group.id === active.g)?.p ? "private" : "group";
  const lead = live(data.l ?? []).find((item) => !item.convertedStudentId && sameStudentIdentity(person, item));
  if (lead) return leadBucket(lead) === "next" ? "next" : "lead";
  const former = live(data.m).some((student) => sameStudentIdentity(person, student) && (student.movedToTab === "renewals" || student.formerAt));
  return former ? "former" : "none";
}

export interface LiveDuplicate {
  kind: "active-and-lead" | "active-and-former-copy" | "active-twice";
  person: string;
  phone: string;
  ids: string[];
}

/**
 * People who break the one-live-place rule. Read-only: it never changes data.
 * Finished-round history rows are ignored on purpose.
 */
export function findLiveDuplicates(data: AcademyData): LiveDuplicate[] {
  const out: LiveDuplicate[] = [];
  const seen: Student[] = [];
  live(data.m).filter((student) => isActiveStudentEnrollment(student, data)).forEach((student) => {
    if (seen.some((other) => sameStudentIdentity(student, other))) return;
    seen.push(student);
    const active = activeEnrollmentsOf(student, data);
    const name = student.n?.trim() || "بدون اسم";
    const phone = student.ph ?? "";
    if (active.length > 1) out.push({ kind: "active-twice", person: name, phone, ids: active.map((item) => item.id) });
    const leads = live(data.l ?? []).filter((lead: Lead) => !lead.convertedStudentId && sameStudentIdentity(student, lead));
    if (leads.length) out.push({ kind: "active-and-lead", person: name, phone, ids: leads.map((lead) => lead.id) });
    const copies = live(data.m).filter((item) => item.movedToTab && !isActiveStudentEnrollment(item, data) && sameStudentIdentity(student, item) && item.id !== student.id);
    if (copies.length) out.push({ kind: "active-and-former-copy", person: name, phone, ids: copies.map((item) => item.id) });
  });
  return out;
}

/**
 * An ended Private whose student has no other place (no live lead, no former-customer copy,
 * no running enrollment). Such a record must stay visible in the Private tab instead of vanishing.
 */
/** Same person by record links or an explicit student code, or same phone AND a matching name. A shared or wrong phone alone is not enough. */
export function strongSamePerson(first: PersonRecord, second: PersonRecord): boolean {
  if (sharesRecordId(first, second)) return true;
  const firstCode = String((first as { studentCode?: string }).studentCode ?? "").trim().toLocaleUpperCase();
  const secondCode = String((second as { studentCode?: string }).studentCode ?? "").trim().toLocaleUpperCase();
  if (firstCode && firstCode === secondCode) return true;
  const a = nameKey(String(first.n ?? "")).split(/\s+/)[0] ?? "";
  const b = nameKey(String(second.n ?? "")).split(/\s+/)[0] ?? "";
  return Boolean(a && b && a === b) && samePerson({ ph: first.ph } as PersonRecord, { ph: second.ph } as PersonRecord);
}

/** Does this exact person (not just someone sharing the phone) have a current place somewhere else? */
function hasOwnPlaceElsewhere(student: Student, data: AcademyData): boolean {
  if (live(data.m).some((other) => other.id !== student.id && strongSamePerson(student, other) && (isActiveStudentEnrollment(other, data) || other.movedToTab === "renewals"))) return true;
  return live(data.l ?? []).some((lead) => !lead.convertedStudentId && strongSamePerson(student, lead));
}

export function endedPrivateWithoutPlace(groupId: string, data: AcademyData): boolean {
  const group = data.g.find((item) => item.id === groupId);
  if (!group || group.x || !group.p) return false;
  return live(data.m).some((student) => student.g === groupId && !student.movedToTab && !isActiveStudentEnrollment(student, data) && !hasOwnPlaceElsewhere(student, data));
}

/** Partial phone search: ignores spaces, "+", dashes, Arabic digits and the leading 0 / country code differences (0112159 finds +20 11 21592661). */
export function phoneMatches(phone: string | undefined, query: string | undefined): boolean {
  const q = personPhone(query);
  if (q.replace(/^0+/, "").length < 3) return false;
  const d = personPhone(phone);
  if (!d) return false;
  const qTrim = q.replace(/^0+/, "");
  const dTrim = d.replace(/^0+/, "");
  const qLocal = qTrim.startsWith("20") && qTrim.length >= 5 ? qTrim.slice(2) : qTrim;
  return d.includes(q) || dTrim.includes(qTrim) || dTrim.includes(qLocal);
}

export interface OutsideDuplicate { id: string; name: string; place: string }

/**
 * Other records in the outside lists (leads, next-round / former customers) that carry the same phone.
 * Read-only; used to flag duplicates next to a name.
 */
export function outsideDuplicates(record: PersonRecord, data: AcademyData): OutsideDuplicate[] {
  const phone = personPhone(record.ph).slice(-9);
  if (phone.length < 8) return [];
  const same = (value?: string) => { const other = personPhone(value).slice(-9); return other.length >= 8 && other === phone; };
  const result: OutsideDuplicate[] = [];
  live(data.l ?? []).forEach((lead) => {
    if (lead.id === record.id || lead.convertedStudentId || !same(lead.ph)) return;
    result.push({ id: lead.id, name: String(lead.n ?? "بدون اسم"), place: leadBucket(lead) === "next" ? "عملاء الراوند الجاي" : "الليدز" });
  });
  live(data.m).forEach((student) => {
    if (student.id === record.id || !same(student.ph)) return;
    const outside = student.movedToTab === "renewals" || (!student.movedToTab && Boolean(student.formerAt) && Number(student.ren) !== 2);
    if (!outside || hasActiveStudentEnrollment(student, data)) return;
    result.push({ id: student.id, name: String(student.n ?? "بدون اسم"), place: "عملاء الراوند الجاي (العملاء القدام)" });
  });
  return result;
}
