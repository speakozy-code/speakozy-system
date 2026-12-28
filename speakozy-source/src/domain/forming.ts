import type { AcademyData, AcademyGroup, FormingGroup, Lead, Student } from "./types";
import { hasActiveStudentEnrollment, sameStudentIdentity, studentCodeFor } from "./customer-stage";
import { isRoundActive, live, studentKind } from "./utils";

/**
 * «جروبات بتتجمع»: a level and the people waiting for it, before any teacher, days or start date exist.
 * People are not copied into it. Each one keeps their single card in the leads / next-round list, and that
 * card only carries `formingId`, so follow-ups go on as usual and nobody appears twice.
 * The link is cleared with "" and never deleted: merging two devices cannot see a removed field.
 */
export type FormingMember = { kind: "lead"; record: Lead } | { kind: "student"; record: Student };

export function formingGroups(data: AcademyData): FormingGroup[] {
  return live(data.forming ?? []);
}

export function formingGroupOf(record: { formingId?: string }, data: AcademyData): FormingGroup | undefined {
  return record.formingId ? formingGroups(data).find((group) => group.id === record.formingId) : undefined;
}

/** Anyone who has started in a running group meanwhile is no longer waiting, so they drop out by themselves. */
export function formingMembers(data: AcademyData, formingId: string): FormingMember[] {
  const linked: FormingMember[] = [
    ...live(data.l).filter((record) => record.formingId === formingId).map((record) => ({ kind: "lead" as const, record })),
    ...live(data.m).filter((record) => record.formingId === formingId).map((record) => ({ kind: "student" as const, record }))
  ];
  return linked
    .filter((member, index) => !linked.slice(0, index).some((seen) => sameStudentIdentity(seen.record, member.record)))
    .filter((member) => !hasActiveStudentEnrollment(member.record, data));
}

function clearLinks(draft: AcademyData, formingId: string): void {
  [...draft.l, ...draft.m].forEach((record) => { if (record.formingId === formingId) record.formingId = ""; });
}

/** Closes the forming group only; its people stay in the lists they were already in. */
export function dissolveFormingGroup(draft: AcademyData, formingId: string, stamp = Date.now()): void {
  const forming = (draft.forming ?? []).find((group) => group.id === formingId);
  if (!forming) return;
  clearLinks(draft, formingId);
  forming.x = 1;
  forming.xa = stamp;
}

/**
 * Turns the whole forming group into a real group in `roundId`, still without teacher, days or dates.
 * Returns an error text and changes nothing when it cannot be done.
 */
export function moveFormingToGroups(draft: AcademyData, formingId: string, roundId: string, newId: () => string, stamp = Date.now()): { groupId: string; moved: number; error: string } {
  const fail = (error: string) => ({ groupId: "", moved: 0, error });
  const forming = formingGroups(draft).find((group) => group.id === formingId);
  if (!forming) return fail("الجروب ده اتنقل أو اتقفل قبل كده.");
  if (!isRoundActive(draft, roundId)) return fail("اختار راوند شغال الأول.");
  const members = formingMembers(draft, formingId);
  if (!members.length) return fail("ضيف طالب واحد على الأقل قبل النقل.");

  const group: AcademyGroup = { id: newId(), r: roundId, p: 0, lv: forming.lv, d: "", tc: "", t1: "", t2: "", s: "", e: "", ss: null, formedAt: stamp };
  draft.g.push(group);
  members.forEach((member) => {
    const source = member.record;
    const past = member.kind === "student" ? member.record : undefined;
    const previousStudentId = member.kind === "student" ? member.record.id : member.record.movedFromStudentId;
    const kind = past ? (studentKind(past) === "new" ? "old" : studentKind(past)) : source.kind ?? "new";
    draft.m.push({
      id: newId(),
      profileId: source.profileId || previousStudentId || source.id,
      studentCode: source.studentCode || studentCodeFor(source),
      g: group.id, r: roundId,
      n: source.n ?? "", ph: source.ph ?? "", lv: source.lv || forming.lv,
      enrollmentType: "group", kind, nw: kind === "new" ? 1 : 0,
      subscriptionClass: past ? "renewal" : source.subscriptionClass ?? (previousStudentId ? "renewal" : "new"),
      source: source.source ?? "", sourceOther: source.sourceOther ?? "",
      subscriptionSource: source.subscriptionSource ?? source.source ?? "",
      subscriptionSourceOther: source.subscriptionSourceOther ?? source.sourceOther ?? "",
      pay: 0, amount: 0, pn: "", ren: 0, lvPaid: past?.lvPaid ?? 1,
      nt: source.nt ?? "", c: [0, 0, 0, 0, 0]
    });
    // The waiting card is archived; a finished round's own row stays untouched as history.
    draft.l.filter((lead) => !lead.x && sameStudentIdentity(source, lead)).forEach((lead) => { lead.x = 1; lead.xa = stamp; });
    if (past?.copiedFromStudentId) { past.x = 1; past.xa = stamp; }
  });
  clearLinks(draft, formingId);
  forming.x = 1;
  forming.xa = stamp;
  forming.movedToGroupId = group.id;
  return { groupId: group.id, moved: members.length, error: "" };
}
