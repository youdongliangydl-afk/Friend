import type { Permission } from './shared';

export const defaultWorkPermission = 'allPermissions' satisfies Permission;

export const workPermissionNames: Record<Permission, string> = {
  allPermissions: '自动执行',
  auto: '智能审批',
  ask: '逐项审批',
};

export const workPermissionOptions = Object.keys(workPermissionNames) as Permission[];
