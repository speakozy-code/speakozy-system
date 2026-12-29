import type { AcademyData, AcademyGroup, Lead, Student } from "./types";
import { hasActiveStudentEnrollment, sameStudentIdentity, studentCodeFor } from "./customer-stage";
import { FORMING_ROUND, isEnrolledStudent, isFormingGroup, isRoundActive, live, studentKind, studentsOf } from "./utils";

/**
 * «جروبات بتتجمع»: a group that has a level and students but no teacher, days or dates yet.
 * It is a normal group row marked `forming`, so its students are real enrollments with the full card
 * (payment, renewal, source, history). `nonArchivedGroups` leaves it out, which keeps it away from
 * attendance, schedules, teachers and counts until it is moved to a round.
 */
export function newFormingGroup(id: string, level: string, note: string, stamp = Date.now()): AcademyGroup {
  return { id, r: FORMING_ROUND, p: 0, forming: 1, lv: level, nt: note, d: "", tc: "", t1: "", t2: "", s: "", e: "", ss: null, createdAt: stamp };
}

export function formingGroups(data: AcademyData): AcademyGroup[] {
  return live(data.g).filter(isFormingGroup);
}

export function formingRoster(data: AcademyData, groupId: string): Student[] {
  return studentsOf(data, groupId).filter(isEnrolledStudent);
}

/** Puts someone from the leads / next-round lists into the group with everything already known about them. */
export function enrolInForming(draft: AcademyData, groupId: string, person: Lead | Student, newId: () => string, stamp = Date.now()): string {
  const group = formingGroups(draft).find((item) => item.id === groupId);
  if (!group) return "الجروب ده اتنقل أو اتلغى.";
  if (hasActiveStudentEnrollment(person, draft)) return "الطالب موجود بالفعل في جروب شغال أو في جروب بيتجمع.";
  // Having once been placed in a group that never started does not make someone an old student.
  const gathering = new Set(draft.g.filter(isFormingGroup).map((item) => item.id));
  const past = draft.m.find((item) => item.id === person.id) ?? draft.m.find((item) => !item.x && !gathering.has(item.g) && sameStudentIdentity(person, item));
  const lead = draft.l.find((item) => item.id === person.id) ?? draft.l.find((item) => !item.x && sameStudentIdentity(person, item));
  const pastKind = past ? studentKind(past) : undefined;
  const kind = pastKind ? (pastKind === "new" ? "old" : pastKind) : lead?.kind ?? "new";
  const source = person.source || person.subscriptionSource || past?.source || lead?.source || "";
  const sourceOther = person.sourceOther || past?.sourceOther || lead?.sourceOther || "";
  draft.m.push({
    id: newId(),
    profileId: person.profileId || past?.profileId || past?.id || person.id,
    studentCode: person.studentCode || studentCodeFor(person),
    g: group.id, r: group.r, enrollmentType: "group",
    n: person.n || past?.n || lead?.n || "", ph: person.ph || past?.ph || lead?.ph || "", lv: person.lv || group.lv,
    kind, nw: kind === "new" ? 1 : 0,
    subscriptionClass: past ? "renewal" : lead?.subscriptionClass ?? "new",
    source, sourceOther, subscriptionSource: source, subscriptionSourceOther: sourceOther,
    pay: 0, ren: 0, lvPaid: 1, nt: person.nt ?? "", c: [0, 0, 0, 0, 0],
    // The follow-up date and its history go on from where the lead stopped.
    fd: person.fd ?? "", fh: person.fh ?? [], fu: person.fu, lu: person.lu, followupDoneAt: person.followupDoneAt, ts: stamp
  });
  draft.l.filter((item) => !item.x && sameStudentIdentity(person, item)).forEach((item) => { item.x = 1; item.xa = stamp; });
  return "";
}

/** Takes a student out of a forming group and back to the next-round list, on their old card when they had one. */
export function returnToNextRound(draft: AcademyData, studentId: string, newId: () => string, stamp = Date.now()): void {
  const student = draft.m.find((item) => item.id === studentId && !item.x);
  if (!student) return;
  student.x = 1;
  student.xa = stamp;
  // A former customer already has a card there that shows again by itself.
  if (draft.m.some((item) => !item.x && item.movedToTab === "renewals" && sameStudentIdentity(student, item))) return;
  const previous = draft.l.filter((item) => sameStudentIdentity(student, item)).sort((a, b) => Number(b.xa ?? b.ts ?? 0) - Number(a.xa ?? a.ts ?? 0))[0];
  const card: Lead = {
    ...(previous ?? { st: "مهتم", followupCat: "interested", ts: stamp }),
    id: previous?.id ?? newId(),
    profileId: student.profileId || student.id, studentCode: student.studentCode || studentCodeFor(student),
    n: student.n ?? "", ph: student.ph ?? "", lv: student.lv ?? "", nt: student.nt ?? "",
    source: student.source ?? "", sourceOther: student.sourceOther ?? "", kind: studentKind(student), subscriptionClass: student.subscriptionClass,
    fd: student.fd ?? "", fh: student.fh ?? [], fu: student.fu, lu: student.lu, followupDoneAt: student.followupDoneAt,
    enrollmentType: "group", bucket: "next", source_sheet: "next round", x: 0
  };
  if (previous) Object.assign(previous, card); else draft.l.push(card);
}

export const hasPaymentRecorded = (student: Student): boolean => Number(student.pay) > 0 || Number(student.amount) > 0;

/** Cancels the group and returns its students. Refused while a payment is recorded, so no income disappears. */
export function dissolveFormingGroup(draft: AcademyData, groupId: string, newId: () => string, stamp = Date.now()): string {
  const group = formingGroups(draft).find((item) => item.id === groupId);
  if (!group) return "الجروب ده اتنقل أو اتلغى قبل كده.";
  const roster = formingRoster(draft, groupId);
  if (roster.some(hasPaymentRecorded)) return "فيه طلاب مسجل لهم دفع في الجروب ده. انقلهم لجروب تاني أو عدّل الدفع الأول.";
  roster.forEach((student) => returnToNextRound(draft, student.id, newId, stamp));
  group.x = 1;
  group.xa = stamp;
  return "";
}

/** Moves the same group, with its students and their payments, into a running round. */
export function moveFormingToRound(draft: AcademyData, groupId: string, roundId: string, stamp = Date.now()): string {
  const group = formingGroups(draft).find((item) => item.id === groupId);
  if (!group) return "الجروب ده اتنقل أو اتلغى قبل كده.";
  if (!isRoundActive(draft, roundId)) return "اختار راوند شغال الأول.";
  const roster = formingRoster(draft, groupId);
  if (!roster.length) return "ضيف طالب واحد على الأقل قبل النقل.";
  group.r = roundId;
  // 0, not deleted: merging two devices cannot see a removed field.
  group.forming = 0;
  group.formedAt = stamp;
  roster.forEach((student) => { student.r = roundId; });
  return "";
}

/**
 * The first release (28 Dec 2026) kept these groups in `data.forming` and only linked people by `formingId`.
 * Turns any of those into real forming groups. The ids are fixed, so two devices doing it at once agree.
 */
export function convertEarlyFormingGroups(data: AcademyData, stamp = Date.now()): boolean {
  const early = Array.isArray(data.forming) ? data.forming as { id: string; lv?: string; nt?: string; createdAt?: number; x?: number }[] : [];
  if (!early.length) return false;
  early.filter((old) => !old.x && !data.g.some((group) => group.id === old.id)).forEach((old) => {
    data.g.push(newFormingGroup(old.id, old.lv ?? "", old.nt ?? "", old.createdAt ?? stamp));
    [...live(data.l), ...live(data.m)].filter((person) => person.formingId === old.id).forEach((person) => {
      enrolInForming(data, old.id, person, () => `forming-${person.id}`, stamp);
    });
  });
  data.forming = [];
  return true;
}
