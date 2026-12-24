/**
 * #2380 — the gateway permission on each score sheet route. The service's
 * role table (score-sheet.rules.spec.ts) then narrows it: a teacher holds
 * exam-scores:enter but only on their own classrooms, and only the principal
 * and the admin lock although the vice principal also holds exams:transition.
 */
import { PERMISSION_KEY } from '@app/auth/decorators/require-permission.decorator';
import { PermissionGuard } from '../../common/guards/permission.guard';
import { ScoreSheetsController } from './score-sheets.controller';

const routes: Array<[keyof ScoreSheetsController, string, string]> = [
  ['list', 'exams', 'view'],
  ['submit', 'exam-scores', 'enter'],
  ['giveBack', 'exams', 'transition'],
  ['check', 'exams', 'transition'],
  ['lock', 'exams', 'transition'],
  ['listChanges', 'exams', 'view'],
  ['requestChange', 'exam-scores', 'enter'],
  ['approve', 'exams', 'transition'],
  ['reject', 'exams', 'transition'],
  ['history', 'exams', 'view'],
];

describe('#2380 score sheet routes: permission per route', () => {
  it.each(routes)('%s needs %s:%s behind the PermissionGuard', (method, resource, action) => {
    const handler = ScoreSheetsController.prototype[method] as unknown as object;
    expect(Reflect.getMetadata(PERMISSION_KEY, handler)).toEqual({ resource, action });
    expect(Reflect.getMetadata('__guards__', handler)).toContain(PermissionGuard);
  });

  it('every route of the controller is in the table', () => {
    const methods = Object.getOwnPropertyNames(ScoreSheetsController.prototype)
      .filter((m) => m !== 'constructor' && Reflect.getMetadata('path', (ScoreSheetsController.prototype as unknown as Record<string, object>)[m]) !== undefined);
    expect(methods.sort()).toEqual(routes.map(([m]) => m).sort());
  });
});
