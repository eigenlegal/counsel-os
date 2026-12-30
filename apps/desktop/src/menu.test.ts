import { describe, expect, test } from 'bun:test';
import type { MenuItemConstructorOptions } from 'electron';
import { buildApplicationMenuTemplate } from './menu';

function flattenLabelsAndRoles(items: MenuItemConstructorOptions[]): { labels: string[]; roles: string[] } {
  const labels: string[] = [];
  const roles: string[] = [];
  for (const item of items) {
    if (item.label) labels.push(item.label);
    if (item.role) roles.push(String(item.role));
    if (Array.isArray(item.submenu)) {
      const sub = flattenLabelsAndRoles(item.submenu);
      labels.push(...sub.labels);
      roles.push(...sub.roles);
    }
  }
  return { labels, roles };
}

describe('buildApplicationMenuTemplate', () => {
  test('packaged macOS menu omits DevTools and default Electron Learn More entries', () => {
    const template = buildApplicationMenuTemplate({
      appName: 'Counsel OS',
      isMac: true,
      isPackaged: true,
      onSwitchWorkspace: () => {},
      onOpenWorkspaceFolder: () => {},
      onOpenExternalUrl: () => {},
      onOpenNoticesFolder: () => {},
    });
    const { labels, roles } = flattenLabelsAndRoles(template);
    expect(labels).toContain('Counsel OS');
    expect(labels).toContain('Switch Workspace…');
    expect(labels).toContain('Reveal Workspace in Finder');
    expect(labels).toContain('Counsel OS Documentation');
    expect(labels).toContain('Third-Party Notices & License');
    expect(labels).not.toContain('Learn More');
    expect(roles).toContain('copy');
    expect(roles).toContain('paste');
    expect(roles).not.toContain('toggleDevTools');
  });

  test('unpackaged Windows menu exposes DevTools and omits macOS app menu', () => {
    const template = buildApplicationMenuTemplate({
      appName: 'Counsel OS',
      isMac: false,
      isPackaged: false,
      onSwitchWorkspace: () => {},
      onOpenWorkspaceFolder: () => {},
      onOpenExternalUrl: () => {},
    });
    const { labels, roles } = flattenLabelsAndRoles(template);
    expect(labels).not.toContain('Counsel OS');
    expect(labels).toContain('Open Workspace Folder');
    expect(roles).toContain('toggleDevTools');
  });
});
