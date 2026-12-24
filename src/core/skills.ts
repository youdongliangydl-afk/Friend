export const MAX_SKILL_BYTES = 16 * 1024;
export const MAX_TURN_SKILLS = 4;
export const SKILL_NAME_PATTERN = '^[a-z0-9]+(?:-[a-z0-9]+)*$';
const skillName = new RegExp(SKILL_NAME_PATTERN);

export interface SkillDescription {
  name: string;
  description: string;
}

export interface SkillRef {
  name: string;
  sha256: string;
  scope: 'global' | 'project';
}

export interface InstalledSkill extends SkillRef, SkillDescription {
  enabled: boolean;
}

export interface TurnSkills {
  catalog: Array<SkillDescription & Partial<Omit<SkillRef, 'name'>>>;
  active: Array<SkillRef & { instructions: string }>;
}

export function isSkillName(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 64 && skillName.test(value);
}

export function isSkillRef(value: TurnSkills['catalog'][number] | undefined): value is SkillDescription & SkillRef {
  return !!value && (value.scope === 'global' || value.scope === 'project') &&
    typeof value.sha256 === 'string' && /^[a-f0-9]{64}$/.test(value.sha256);
}
