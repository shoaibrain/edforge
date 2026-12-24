/**
 * #2380 — the score sheet rules: the state graph, the role table, and which
 * parts of a paper a mark change touches.
 */
import { SCORE_SHEET_ROLES, SCORE_SHEET_TRANSITIONS, changedParts, enteredFor, isSelfCheck, partsOf, roleMay, scoreVersionConflict, type SheetPermission } from './score-sheet.rules';

const whole = { components: undefined };
const split = { components: [{ code: 'theory', fullMarks: 75, passMarks: 27 }, { code: 'practical', fullMarks: 25, passMarks: 9 }] };

describe('#2380 sheet state graph', () => {
  it.each([
    ['entering', 'submit', 'submitted'],
    ['submitted', 'return', 'entering'],
    ['submitted', 'check', 'checked'],
    ['checked', 'lock', 'locked'],
  ] as const)('%s --%s--> %s', (from, action, to) => {
    expect(SCORE_SHEET_TRANSITIONS[from][action]).toBe(to);
  });

  it('has no other edge: a checked sheet is never reopened, a locked one goes nowhere', () => {
    const edges = Object.entries(SCORE_SHEET_TRANSITIONS).flatMap(([from, m]) => Object.keys(m).map((a) => `${from}:${a}`));
    expect(edges.sort()).toEqual(['checked:lock', 'entering:submit', 'submitted:check', 'submitted:return']);
    expect(SCORE_SHEET_TRANSITIONS.locked).toEqual({});
  });
});

describe('#2380 role table', () => {
  const roles = ['Teacher', 'VicePrincipal', 'Principal', 'TenantAdmin', 'Accountant', 'Staff', 'Counselor', 'Nurse', 'Parent', 'Student', undefined] as const;
  // [permission, role] → allowed for a Teacher on their own classroom / on another's
  const expected: Record<SheetPermission, Record<string, [boolean, boolean]>> = {
    edit: { Teacher: [true, false], VicePrincipal: [true, true], Principal: [true, true], TenantAdmin: [true, true] },
    submit: { Teacher: [true, false], VicePrincipal: [true, true], Principal: [true, true], TenantAdmin: [true, true] },
    return: { VicePrincipal: [true, true], Principal: [true, true], TenantAdmin: [true, true] },
    check: { VicePrincipal: [true, true], Principal: [true, true], TenantAdmin: [true, true] },
    lock: { Principal: [true, true], TenantAdmin: [true, true] },
    request_change: { Teacher: [true, false], VicePrincipal: [true, true], Principal: [true, true], TenantAdmin: [true, true] },
    decide_change: { VicePrincipal: [true, true], Principal: [true, true], TenantAdmin: [true, true] },
  };

  for (const permission of Object.keys(SCORE_SHEET_ROLES) as SheetPermission[]) {
    for (const role of roles) {
      const [own, other] = expected[permission][role ?? ''] ?? [false, false];
      it(`${permission} by ${role ?? 'no role'}: own classroom ${own}, another's ${other}`, () => {
        expect(roleMay(permission, role, true)).toBe(own);
        expect(roleMay(permission, role, false)).toBe(other);
      });
    }
  }

  it('a teacher never checks, returns, locks or decides a change, even on their own classroom', () => {
    for (const p of ['check', 'return', 'lock', 'decide_change'] as const) expect(roleMay(p, 'Teacher', true)).toBe(false);
  });

  it('the vice principal checks but does not lock', () => {
    expect(roleMay('check', 'VicePrincipal', false)).toBe(true);
    expect(roleMay('lock', 'VicePrincipal', false)).toBe(false);
  });
});

describe('#2380 parts of a paper', () => {
  it('a paper without components has one part, whole', () => {
    expect(partsOf(whole)).toEqual(['whole']);
  });

  it('a split paper has one part per component', () => {
    expect(partsOf(split)).toEqual(['theory', 'practical']);
  });
});

describe('#2380 changedParts', () => {
  const live = (m: object) => ({ isActive: true, ...m });

  it('a new mark touches every part', () => {
    expect(changedParts(split, undefined, live({ rawScore: 50, componentScores: { theory: 40, practical: 10 } }))).toEqual(['theory', 'practical']);
    expect(changedParts(whole, undefined, live({ rawScore: 50 }))).toEqual(['whole']);
  });

  it('deleting or restoring a mark touches every part', () => {
    expect(changedParts(split, live({ rawScore: 1 }), null)).toEqual(['theory', 'practical']);
    expect(changedParts(whole, { rawScore: 1, isActive: false }, live({ rawScore: 1 }))).toEqual(['whole']);
  });

  it('changing one component touches that part only', () => {
    expect(changedParts(split,
      live({ rawScore: 50, componentScores: { theory: 40, practical: 10 } }),
      live({ rawScore: 52, componentScores: { theory: 40, practical: 12 } }))).toEqual(['practical']);
  });

  it('entering a component that was missing touches that part only', () => {
    expect(changedParts(split, live({ rawScore: 40, componentScores: { theory: 40 } }), live({ rawScore: 50, componentScores: { theory: 40, practical: 10 } }))).toEqual(['practical']);
  });

  it('a total changed without component marks touches every part', () => {
    expect(changedParts(split, live({ rawScore: 40 }), live({ rawScore: 41 }))).toEqual(['theory', 'practical']);
  });

  it('marking not taking (or back) touches every part', () => {
    expect(changedParts(split, live({ rawScore: 40, componentScores: { theory: 40, practical: 0 } }), live({ rawScore: 0, notTaking: true }))).toEqual(['theory', 'practical']);
    expect(changedParts(whole, live({ rawScore: 0, notTaking: true }), live({ rawScore: 30 }))).toEqual(['whole']);
  });

  it('an unchanged mark touches nothing', () => {
    expect(changedParts(whole, live({ rawScore: 30 }), live({ rawScore: 30 }))).toEqual([]);
    expect(changedParts(split, live({ rawScore: 50, componentScores: { theory: 40, practical: 10 } }), live({ rawScore: 50, componentScores: { theory: 40, practical: 10 } }))).toEqual([]);
  });
});

describe('#2380 enteredFor — absent is not zero', () => {
  it('no mark is missing, not a zero', () => {
    expect(enteredFor(undefined, 'whole')).toBe('missing');
    expect(enteredFor({ rawScore: 0, isActive: false }, 'whole')).toBe('missing');
  });

  it('a zero is an entered mark', () => {
    expect(enteredFor({ rawScore: 0, isActive: true }, 'whole')).toBe('entered');
  });

  it('not taking is its own state', () => {
    expect(enteredFor({ rawScore: 0, notTaking: true, isActive: true }, 'theory')).toBe('notTaking');
  });

  it('a split mark is entered per component', () => {
    const m = { rawScore: 40, componentScores: { theory: 40 }, isActive: true };
    expect(enteredFor(m, 'theory')).toBe('entered');
    expect(enteredFor(m, 'practical')).toBe('missing');
  });
});

describe('#2380 scoreVersionConflict', () => {
  it('names the current version and who changed it', () => {
    const err = scoreVersionConflict({ examScoreId: 'e', version: 3, updatedBy: 'u-2', updatedAt: '2026-12-01T00:00:00.000Z', rawScore: 44, isActive: true }, 2);
    expect(err.getStatus()).toBe(409);
    expect(err.getResponse()).toMatchObject({
      code: 'SCORE_VERSION_CONFLICT',
      meta: { expectedVersion: 2, currentVersion: 3, updatedBy: 'u-2', updatedAt: '2026-12-01T00:00:00.000Z', rawScore: 44, notTaking: false },
    });
  });

  it('a mark gone since it was read has no current version', () => {
    expect(scoreVersionConflict(undefined, 2).getResponse()).toMatchObject({ meta: { expectedVersion: 2, currentVersion: null } });
  });
});

describe('#2380 four eyes: the submitter does not check or return', () => {
  it.each([
    ['check', 'u1', 'u1', true],
    ['return', 'u1', 'u1', true],
    ['check', 'u1', 'u2', false],
    ['return', 'u1', 'u2', false],
    ['lock', 'u1', 'u1', false],
    ['submit', 'u1', 'u1', false],
    ['check', undefined, 'u1', false],
  ] as const)('%s with submittedBy=%s by %s: self check %s', (action, submittedBy, userId, self) => {
    expect(isSelfCheck(action, submittedBy, userId)).toBe(self);
  });
});
