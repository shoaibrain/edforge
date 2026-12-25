"""Builds a made-up school year and works out the expected results from the written rules below.

It shares no code with the backend: run `python3 build_year.py` to rewrite year.json,
which school-year.spec.ts replays through the real result, promotion, gradebook, GPA
and attendance code. All arithmetic is exact (fractions), rounded once, half up.

Rules (what a school expects; see README.md for where each comes from):
  R1  A paper with no mark is absent: it earns NG (0 points) and its full marks still count.
  R2  A paper marked "not taking" (optional subject not chosen, joined later) is left off.
  R3  A paper with parts is passed when every part reaches its pass mark; one without, when the
      total reaches the paper's. In Nepal theory needs 35% and practical or internal 40%, and a
      paper with a failed part is NG with no grade points.
  R4  A letter is the highest band whose floor the percentage (2 decimals) reaches.
  R5  Overall percentage = marks earned / full marks of the papers sat.
  R6  GPA = credit-weighted mean of the subject grade points.
  R7  Division schools: the card fails if any subject is failed; a fail has no division.
  R8  Position is within one grade, by total; equal totals share it and the next is skipped;
      a student absent from every paper has none.
  R9  The newest entry for a paper replaces older ones (correction, late retake).
  R10 Year end: retained if any subject of the final exam is failed or attendance is under
      the minimum, otherwise promoted. A division school fails a subject by its pass marks
      (R3); a letter school by its letter (F or NG).
  R11 Attendance: present, late and remote 1; half day 0.5; absent 0; excused 0.
"""
import json, math, random
from datetime import date, timedelta
from fractions import Fraction as F
from pathlib import Path


def half_up(x, places=2):
    q = 10 ** places
    return float(F(math.floor(F(x) * q + F(1, 2)), q))


NP_BANDS = [("A+", 90, 4.0, True), ("A", 80, 3.6, True), ("B+", 70, 3.2, True), ("B", 60, 2.8, True),
            ("C+", 50, 2.4, True), ("C", 40, 2.0, True), ("D", 35, 1.6, True), ("NG", 0, 0.0, False)]
US_BANDS = [("A", 90, 4.0, True), ("B", 80, 3.0, True), ("C", 70, 2.0, True), ("D", 60, 1.0, True), ("F", 0, 0.0, False)]
NP_DIVISIONS = [("Distinction", 85), ("First Division", 65), ("Second Division", 50), ("Third Division", 40)]

SCHOOLS = {
    "PABSON": dict(bands=NP_BANDS, divisions=NP_DIVISIONS, scheme="division", pass_pct=35, part_pct={"PR": 40}, attend_min=80,
                   grades=["5", "8", "9"], weekend={5}, subjects=[
                       ("ENG", 5, None), ("MATH", 5, None), ("SCI", 4, (75, 25)), ("SOC", 4, None), ("NEP", 5, (75, 25)), ("COMP", 2, (50, 50))]),
    "GENERIC": dict(bands=US_BANDS, divisions=[], scheme="letter_gpa", pass_pct=60, attend_min=90,
                    grades=["6", "9", "11"], weekend={5, 6}, subjects=[
                        ("ENG", 1, None), ("MATH", 1, None), ("SCI", 1, (70, 30)), ("HIST", 1, None), ("SPAN", 0.5, None), ("ART", 0.5, None)]),
}
OPTIONAL = {"COMP", "ART"}
CODE = {"present": "P", "absent": "A", "late": "L", "half_day": "H", "excused": "E"}
EXAMS = [("unit-1", "unit_test", 25), ("terminal-1", "terminal", 100), ("unit-2", "unit_test", 25), ("final", "final", 100)]
PER_GRADE = 16


def letter(bands, pct):
    for name, floor, points, passing in bands:
        if pct >= floor:
            return name, points, passing
    raise ValueError(pct)


def papers_for(school, grade, max_marks):
    out = []
    for code, credit, split in school["subjects"]:
        p = dict(examCourseId=f"{code}-{grade}", courseId=f"{code}-{grade}", academicSubject=code, maxMarks=max_marks,
                 passingMarks=math.ceil(max_marks * school["pass_pct"] / 100), creditHours=credit)
        if split and max_marks == 100:
            p["components"] = [dict(code=c, fullMarks=full, passMarks=math.ceil(full * school.get("part_pct", {}).get(c, school["pass_pct"]) / 100))
                               for c, full in zip(("TH", "PR"), split)]
        out.append(p)
    return out


def mark(rng, paper, ability):
    """A plausible mark: a student's ability with some spread per paper and part."""
    def one(full):
        return max(0, min(full, round(full * rng.gauss(ability, 0.09))))
    if "components" in paper:
        parts = {c["code"]: one(c["fullMarks"]) for c in paper["components"]}
        return dict(rawScore=sum(parts.values()), componentScores=parts)
    return dict(rawScore=one(paper["maxMarks"]))


def split_total(paper, total):
    """A total spread over a paper's parts in proportion to their full marks."""
    if "components" not in paper:
        return dict(rawScore=total)
    first = paper["components"][0]
    th = round(total * first["fullMarks"] / paper["maxMarks"])
    return dict(rawScore=total, componentScores={"TH": th, "PR": total - th})


def build(name, school, rng):
    students = []
    for grade in school["grades"]:
        for i in range(PER_GRADE):
            sid = f"{name[0]}{grade}-{i:02d}"
            students.append(dict(id=sid, grade=grade, ability=rng.uniform(0.38, 0.93), optional=i % 2 == 0, story=None))
    by_grade = {g: [s for s in students if s["grade"] == g] for g in school["grades"]}
    for g, group in by_grade.items():
        group[0]["story"] = "topper"
        group[1]["story"] = "theory-fail"          # fails theory, high practical
        group[2]["story"] = "below-pass-mark"      # one subject just under the paper's pass mark
        group[3]["story"] = "absent-one-paper"
        group[4]["story"] = "late-joiner"          # papers before joining marked not taking
        group[5]["story"] = "leaver"               # gone before the second half
        group[6]["story"] = "corrected-mark"
        group[7]["story"] = "retake"
        group[8]["story"] = "tie"
        group[9]["story"] = "tie"
        group[10]["story"] = "edge-85"             # exactly on a band or division edge
        group[11]["story"] = "edge-under"
        group[12]["story"] = "low-attendance"
        group[13]["story"] = "failing"

    exams = []
    for exam_id, exam_type, max_marks in EXAMS:
        papers = [p for g in school["grades"] for p in papers_for(school, g, max_marks)]
        scores, stamp = [], 0

        def put(student, paper, **values):
            nonlocal stamp
            stamp += 1
            scores.append(dict(examCourseId=paper["examCourseId"], enrollmentId=student["id"],
                               updatedAt=f"2027-01-01T00:00:{stamp:06d}", version=1, **values))

        sitting = []
        for g, group in by_grade.items():
            mine = [p for p in papers if p["examCourseId"].endswith(f"-{g}")]
            tie_marks = None
            for s in group:
                if s["story"] == "leaver" and exam_id in ("unit-2", "final"):
                    continue
                sitting.append(s)
                taken = [p for p in mine if p["academicSubject"] not in OPTIONAL or s["optional"]]
                story = s["story"]
                marks = {p["academicSubject"]: mark(rng, p, {"topper": 0.95, "failing": 0.27}.get(story, s["ability"])) for p in taken}
                if story == "tie":
                    tie_marks = tie_marks or {k: v for k, v in marks.items()}
                    marks = {p["academicSubject"]: tie_marks.get(p["academicSubject"], marks[p["academicSubject"]]) for p in taken}
                if story in ("edge-85", "edge-under"):
                    pct = 85 if name == "PABSON" else 90
                    target = sum(p["maxMarks"] for p in taken) * pct // 100 - (story == "edge-under")
                    base, extra = divmod(target, len(taken))
                    marks = {p["academicSubject"]: split_total(p, base + (i < extra)) for i, p in enumerate(taken)}
                for p in taken:
                    code, values = p["academicSubject"], marks[p["academicSubject"]]
                    if story == "theory-fail" and "components" in p:
                        th, pr = p["components"]
                        values = dict(componentScores={"TH": th["passMarks"] - 3, "PR": pr["fullMarks"]},
                                      rawScore=th["passMarks"] - 3 + pr["fullMarks"])
                    if story == "below-pass-mark" and code == "MATH":
                        values = split_total(p, p["passingMarks"] - 1)
                    if story == "absent-one-paper" and code == "SOC" or story == "absent-one-paper" and code == "HIST":
                        continue
                    if story == "late-joiner" and exam_id == "unit-1":
                        values = dict(rawScore=0, notTaking=True)
                    if story in ("corrected-mark", "retake") and code == "ENG":
                        put(s, p, **split_total(p, 1 if story == "corrected-mark" else 0))
                    put(s, p, **values)
                for p in mine:
                    if p not in taken:
                        put(s, p, rawScore=0, notTaking=True)
        exams.append(dict(examId=exam_id, examType=exam_type, papers=papers, scores=scores,
                          enrollments=[dict(enrollmentId=s["id"], studentId=s["id"], gradeLevel=s["grade"]) for s in sitting]))
        exams[-1]["expected"] = grade_exam(school, exams[-1])

    attendance = build_attendance(school, students, rng)
    year_end = {}
    final = exams[-1]["expected"]
    for s in students:
        if s["id"] not in final:
            continue
        courses = final[s["id"]]["courses"].values()
        failed = any(not c["pass"] if school["scheme"] == "division" else c["grade"] in ("F", "NG") for c in courses)
        short = attendance["expected"][s["id"]]["year"]["markedRate"] < school["attend_min"]
        year_end[s["id"]] = dict(grade=s["grade"], decision="retained" if failed or short else "promoted",
                                 story=s["story"], failedSubject=failed, lowAttendance=short)
    return dict(archetype=name, scheme=school["scheme"], attendMin=school["attend_min"], grades=school["grades"],
                students=[dict(id=s["id"], grade=s["grade"], story=s["story"]) for s in students],
                exams=exams, yearEnd=year_end, attendance=attendance)


def grade_exam(school, exam):
    newest = {}
    for row in exam["scores"]:                                    # R9: rows are in time order
        newest[(row["enrollmentId"], row["examCourseId"])] = row
    cards = {}
    for e in exam["enrollments"]:
        courses, total, full, points, weight = {}, 0, 0, F(0), F(0)
        for p in exam["papers"]:
            if not p["examCourseId"].endswith(f"-{e['gradeLevel']}"):
                continue
            row = newest.get((e["enrollmentId"], p["examCourseId"]))
            if row and row.get("notTaking"):
                continue                                          # R2
            if row is None:                                       # R1
                grade, gpa, passed, raw = "NG", 0.0, False, 0
            else:
                raw = row["rawScore"]
                grade, gpa, _ = letter(school["bands"], half_up(F(raw * 100, p["maxMarks"])))
                if "components" in p:                             # R3
                    passed = all(row["componentScores"][c["code"]] >= c["passMarks"] for c in p["components"])
                else:
                    passed = raw >= p["passingMarks"]
                if school["scheme"] == "division" and not passed:
                    grade, gpa = "NG", 0.0
            courses[p["examCourseId"]] = dict(raw=raw, grade=grade, gpa=gpa, absent=row is None, **{"pass": passed})
            total += raw
            full += p["maxMarks"]
            credit = F(str(p["creditHours"]))
            points += F(str(gpa)) * credit
            weight += credit
        if not courses:
            continue
        pct = half_up(F(total * 100, full))
        card = dict(grade=e["gradeLevel"], courses=courses, total=total, max=full, percentage=pct,
                    gpa=float(points / weight), letter=letter(school["bands"], pct)[0])
        if school["scheme"] == "division":                        # R7
            ok = all(c["pass"] for c in courses.values())
            card["result"] = "pass" if ok else "fail"
            card["division"] = next((label for label, floor in school["divisions"] if pct >= floor), None) if ok else None
        cards[e["enrollmentId"]] = card
    for sid, card in cards.items():                               # R8
        if all(c["absent"] for c in card["courses"].values()):
            card["rank"] = None
            continue
        card["rank"] = 1 + sum(1 for o in cards.values() if o["grade"] == card["grade"]
                               and not all(c["absent"] for c in o["courses"].values()) and o["total"] > card["total"])
    return cards


def build_attendance(school, students, rng):
    start, end = date(2026, 4, 14), date(2027, 3, 31)
    if school["scheme"] != "division":
        start, end = date(2026, 8, 24), date(2027, 6, 11)
    holidays = set()
    for first, days in ((start + timedelta(days=60), 5), (start + timedelta(days=170), 12), (start + timedelta(days=250), 3)):
        holidays |= {first + timedelta(days=i) for i in range(days)}
    school_days = []
    d = start
    while d <= end:
        if d.weekday() not in school["weekend"] and d not in holidays:
            school_days.append(d.isoformat())
        d += timedelta(days=1)
    weights = {"present": F(1), "late": F(1), "remote": F(1), "half_day": F(1, 2), "absent": F(0), "excused": F(0)}
    mid = len(school_days) // 2
    records, expected = {}, {}
    for s in students:
        days = school_days[30:] if s["story"] == "late-joiner" else school_days[:mid] if s["story"] == "leaver" else school_days
        away = 0.30 if s["story"] == "low-attendance" else 0.04
        rows = []
        for day in days:
            if rng.random() < 0.02:
                continue                                          # register not taken for this student
            status = rng.choices(["present", "absent", "late", "half_day", "excused"], [1 - away - 0.07, away * 0.7, 0.04, 0.03, away * 0.3])[0]
            rows.append(dict(date=day, status=status))
        marked = {r["date"]: r["status"] for r in rows}
        records[s["id"]] = "".join(CODE[marked[d]] if d in marked else ("." if d in days else " ") for d in school_days)

        def totals(span, mine):
            attended = sum((weights[r["status"]] for r in mine), F(0))
            n = len(mine)
            return dict(schoolDays=len(span), recorded=n, attended=float(attended),
                        absent=sum(r["status"] == "absent" for r in mine), excused=sum(r["status"] == "excused" for r in mine),
                        markedRate=half_up(attended * 100 / n, 1) if n else None,
                        expectedRate=half_up(attended * 100 / len(span), 1) if span else None)
        months = sorted({d[:7] for d in days})
        expected[s["id"]] = dict(year=totals(days, rows), months={
            m: totals([d for d in days if d[:7] == m], [r for r in rows if r["date"][:7] == m]) for m in months})
    return dict(schoolDays=school_days, records=records, expected=expected)


def build_gradebook(rng):
    """Term coursework: category weights, drop lowest, missing, excused, blank and extra credit."""
    categories = [("tests", 30), ("quizzes", 20), ("homework", 20), ("participation", 10), ("projects", 20)]
    cases = []
    for n in range(120):
        school = SCHOOLS["PABSON" if n % 2 else "GENERIC"]
        drop = {"quizzes": 1} if n % 3 == 0 else {}
        entries, k = [], 0
        for cat, _ in categories:
            if n % 7 == 0 and cat == "projects":
                continue                                          # category with no work yet
            for _ in range(rng.randint(2, 4)):
                k += 1
                possible = rng.choice([10, 20, 25, 50])
                e = dict(assignmentId=f"a{k}", categoryId=cat, possiblePoints=possible)
                roll = rng.random()
                if roll < 0.06:
                    e["isMissing"] = True
                elif roll < 0.10:
                    e["isExcused"] = True
                elif roll >= 0.14:
                    e["earnedPoints"] = rng.randint(int(possible * 0.3), possible)
                entries.append(e)
        if n % 11 == 0:
            entries.append(dict(assignmentId="bonus", categoryId="tests", possiblePoints=5, earnedPoints=5, isExtraCredit=True))
        cases.append(dict(id=f"g{n}", bands=[list(b) for b in school["bands"]], passMark=school["pass_pct"], categories=categories,
                          drop=drop, entries=entries, expected=grade_coursework(school, categories, drop, entries)))
    return cases


def grade_coursework(school, categories, drop, entries):
    live = [e for e in entries if not e.get("isExcused")]
    total, weights = F(0), 0
    for cat, weight in categories:
        mine = [e for e in live if e["categoryId"] == cat]
        scored = [e for e in mine if "earnedPoints" in e and not e.get("isExtraCredit")]
        for e in sorted(scored, key=lambda e: F(e["earnedPoints"], e["possiblePoints"]))[:drop.get(cat, 0) if len(mine) > drop.get(cat, 0) else 0]:
            mine.remove(e)
        counted = [e for e in mine if "earnedPoints" in e or e.get("isMissing")]
        possible = sum(e["possiblePoints"] for e in counted if not e.get("isExtraCredit"))
        if not counted or not possible:
            continue
        earned = sum(e.get("earnedPoints", 0) for e in counted if not e.get("isMissing"))
        total += F(earned * 100, possible) * weight
        weights += weight
    if not weights:
        return None
    pct = half_up(total / weights)
    return dict(percentage=pct, letter=letter(school["bands"], pct)[0], passed=pct >= school["pass_pct"])


def main():
    rng = random.Random(2027)
    year = dict(schools=[build(n, s, rng) for n, s in SCHOOLS.items()], gradebook=build_gradebook(rng))
    Path(__file__).with_name("year.json").write_text(json.dumps(year, separators=(",", ":")) + "\n")
    for s in year["schools"]:
        print(s["archetype"], len(s["students"]), "students", sum(len(e["expected"]) for e in s["exams"]), "cards",
              sum(len(c["courses"]) for e in s["exams"] for c in e["expected"].values()), "subject results")


if __name__ == "__main__":
    main()
