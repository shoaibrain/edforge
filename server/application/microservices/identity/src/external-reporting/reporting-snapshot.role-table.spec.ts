/**
 * CORE-1.B02 (SEC-08): every IEMIS snapshot route — including the list, read
 * and download reads — is TenantAdmin only.
 */
import { createAccessHarness, PERSONAS, roleTable, SCHOOL } from '../../../../test/access-harness';
import { ReportingSnapshotController } from './reporting-snapshot.controller';

const noop = async () => undefined;
const tenantAdminOnly = Object.fromEntries(PERSONAS.map((p) => [p, p === 'TenantAdmin' ? 'allow' : 403]));

describe('reporting snapshots role table (CORE-1.B02)', () => {
  const routes = [
    ['GET /reporting/snapshots', ReportingSnapshotController.prototype.list, {}],
    ['GET /reporting/snapshots/:snapshotId', ReportingSnapshotController.prototype.read, { snapshotId: 's' }],
    ['GET /reporting/snapshots/:snapshotId/download', ReportingSnapshotController.prototype.download, { snapshotId: 's' }],
    ['POST /reporting/snapshots', ReportingSnapshotController.prototype.create, {}],
    ['POST /reporting/snapshots/preflight', ReportingSnapshotController.prototype.preflight, {}],
    ['PATCH /reporting/snapshots/:snapshotId/transition', ReportingSnapshotController.prototype.transition, { snapshotId: 's' }],
  ] as const;

  it.each(routes)('%s', async (_name, handler, params) => {
    const h = createAccessHarness({ service: 'identity', includeClassGuards: true });
    const out = await roleTable(
      h,
      { controller: ReportingSnapshotController, handler, params, query: { schoolId: SCHOOL } },
      noop,
    );
    expect(out).toEqual(tenantAdminOnly);
  });
});
