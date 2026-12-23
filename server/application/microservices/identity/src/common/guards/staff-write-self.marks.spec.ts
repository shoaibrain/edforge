/**
 * #2374 — `StaffWriteSelf` opens a handler to the staff member themselves. Only
 * asking for and withdrawing one's own leave carry it; a mark added anywhere
 * else (a staff record edit, say) must fail here first.
 */
import * as fs from 'fs';
import * as path from 'path';
import { STAFF_WRITE_SELF } from './staff-write-scope.guard';

const SRC = path.join(__dirname, '..', '..');

function controllerFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) return controllerFiles(full);
    return e.name.endsWith('.controller.ts') ? [full] : [];
  });
}

function selfMarked(): { handlers: string[]; classes: string[]; controllers: number } {
  const handlers: string[] = [];
  const classes: string[] = [];
  let controllers = 0;
  for (const file of controllerFiles(SRC)) {
    const mod = require(file) as Record<string, unknown>;
    for (const exported of Object.values(mod)) {
      if (typeof exported !== 'function' || Reflect.getMetadata('path', exported) === undefined) continue;
      controllers += 1;
      if (Reflect.getMetadata(STAFF_WRITE_SELF, exported)) classes.push(exported.name);
      const proto = (exported as { prototype: Record<string, unknown> }).prototype;
      for (const name of Object.getOwnPropertyNames(proto)) {
        if (name === 'constructor' || typeof proto[name] !== 'function') continue;
        if (Reflect.getMetadata(STAFF_WRITE_SELF, proto[name] as object)) handlers.push(`${exported.name}.${name}`);
      }
    }
  }
  return { handlers: handlers.sort(), classes, controllers };
}

describe('StaffWriteSelf marks only the own-leave ask and withdraw (#2374)', () => {
  const found = selfMarked();

  it('reads the identity controllers', () => {
    expect(found.controllers).toBeGreaterThan(10);
  });

  it('exactly LeaveController.createLeaveRequest and LeaveController.cancelLeaveRequest', () => {
    expect(found.handlers).toEqual(['LeaveController.cancelLeaveRequest', 'LeaveController.createLeaveRequest']);
  });

  it('is never set on a whole controller', () => {
    expect(found.classes).toEqual([]);
  });
});
