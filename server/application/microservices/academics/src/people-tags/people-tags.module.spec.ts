import { Test } from '@nestjs/testing';
import { PeopleTagsModule } from './people-tags.module';
import { PeopleViewerService } from './people-viewer';

describe('PeopleTagsModule boots', () => {
  it('resolves every provider, the viewer with its review-lock check in place (#2395)', async () => {
    const mod = await Test.createTestingModule({ imports: [PeopleTagsModule] }).compile();
    const viewer = mod.get(PeopleViewerService);
    expect(typeof viewer.isReviewLocked).toBe('function');
  });
});
