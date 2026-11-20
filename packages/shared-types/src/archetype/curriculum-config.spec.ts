import { archetypeCurriculumSchema } from '../schemas/academics/grade-level-rules.schema';
import { ACTIVE_ARCHETYPES } from '../locale/tenant-locale-defaults';
import { ARCHETYPE_CURRICULUM_TABLE, curriculumBandForGrade, getArchetypeCurriculum } from './curriculum-config';

describe('archetype curriculum config (ACAD-2.B08)', () => {
  it('has a valid row for every active archetype', () => {
    for (const archetype of ACTIVE_ARCHETYPES) {
      expect(archetypeCurriculumSchema.parse(ARCHETYPE_CURRICULUM_TABLE[archetype]).archetype).toBe(archetype);
    }
  });

  it('names the course requirements per archetype (ACAD-2.B05)', () => {
    expect(getArchetypeCurriculum('PABSON')!.requirementLabels).toEqual({ compulsory: 'Compulsory', optional: 'Optional', school_added: 'School-added' });
    expect(getArchetypeCurriculum('GENERIC')!.requirementLabels).toEqual({ compulsory: 'Required', optional: 'Elective', school_added: 'School-added' });
  });

  it('gives GENERIC empty defaults', () => {
    expect(getArchetypeCurriculum('GENERIC')).toMatchObject({ bands: [] });
  });

  it('is null for an archetype that is not active', () => {
    expect(getArchetypeCurriculum('CBSE_IN')).toBeNull();
    expect(getArchetypeCurriculum(undefined)).toBeNull();
  });

  // The tenant UI's grade map (CORE_BY_ARCHETYPE.PABSON) as compulsory keys per band.
  it('PABSON compulsory subjects per band match the UI grade map', () => {
    const pabson = getArchetypeCurriculum('pabson');
    const byBand = Object.fromEntries(pabson!.bands.map((b) => [b.key, b.compulsory.map((s) => s.key)]));
    expect(byBand).toEqual({
      pre_primary: [],
      grades_1_3: ['mathematics', 'nepali', 'english', 'our_surroundings', 'local_subject'],
      grades_4_8: ['mathematics', 'nepali', 'english', 'science', 'social_studies', 'health_physical_creative_arts', 'local_subject'],
      grades_9_10: ['mathematics', 'nepali', 'english', 'science', 'social_studies'],
      grades_11_12: ['nepali', 'english'],
    });
  });

  it('PABSON covers every canonical grade once, with only pre-primary not credit-bearing', () => {
    const bands = getArchetypeCurriculum('PABSON')!.bands;
    const grades = bands.flatMap((b) => b.grades);
    expect(grades).toEqual(['ECD', 'PPC', '1', '2', '3', '4', '5', '6', '7', '8', '9', '10', '11', '12']);
    expect(bands.filter((b) => !b.creditBearing).map((b) => b.key)).toEqual(['pre_primary']);
  });

  it('Grades 1–3 Our Surroundings is met by social studies or EPH courses', () => {
    const band = getArchetypeCurriculum('PABSON')!.bands.find((b) => b.key === 'grades_1_3')!;
    expect(band.compulsory.find((s) => s.key === 'our_surroundings')!.academicSubjects)
      .toEqual(['social_studies', 'environment_population_health']);
  });

  it('only Grades 9–10 have optional groups and only Grades 11–12 have streams', () => {
    const bands = getArchetypeCurriculum('PABSON')!.bands;
    expect(bands.filter((b) => b.optionalGroups.length > 0).map((b) => b.key)).toEqual(['grades_9_10']);
    expect(bands.filter((b) => b.streams.length > 0).map((b) => b.key)).toEqual(['grades_11_12']);
  });

  it.each([
    ['NUR', 'pre_primary'],
    ['PG', 'pre_primary'],
    ['UKG', 'pre_primary'],
    ['Class 7', 'grades_4_8'],
    ['3', 'grades_1_3'],
    ['10', 'grades_9_10'],
    ['12', 'grades_11_12'],
  ])('a school label %s falls in band %s', (label, band) => {
    expect(curriculumBandForGrade(getArchetypeCurriculum('PABSON'), label)?.key).toBe(band);
  });

  it('a label that maps to no canonical grade, or no rules, has no band', () => {
    expect(curriculumBandForGrade(getArchetypeCurriculum('PABSON'), 'KG-1')).toBeNull();
    expect(curriculumBandForGrade(getArchetypeCurriculum('GENERIC'), '7')).toBeNull();
    expect(curriculumBandForGrade(null, '7')).toBeNull();
  });
});
