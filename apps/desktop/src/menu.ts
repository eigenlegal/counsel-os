import type { MenuItemConstructorOptions } from 'electron';

export interface AppMenuHandlers {
  appName: string;
  isMac: boolean;
  isPackaged: boolean;
  onSwitchWorkspace: () => void;
  onOpenWorkspaceFolder: () => void;
  onOpenExternalUrl: (url: string) => void;
  onOpenNoticesFolder?: () => void;
}

const DOCS_URL = 'https://github.com/eigenlegal/counsel-os#readme';
const ISSUES_URL = 'https://github.com/eigenlegal/counsel-os/issues';

/** Builds the native Counsel OS application menu without default Electron placeholder links. */
export function buildApplicationMenuTemplate(handlers: AppMenuHandlers): MenuItemConstructorOptions[] {
  const template: MenuItemConstructorOptions[] = [];

  if (handlers.isMac) {
    template.push({
      label: handlers.appName,
      submenu: [
        { role: 'about' },
        { type: 'separator' },
        { role: 'services' },
        { type: 'separator' },
        { role: 'hide' },
        { role: 'hideOthers' },
        { role: 'unhide' },
        { type: 'separator' },
        { role: 'quit' },
      ],
    });
  }

  template.push({
    label: 'File',
    submenu: [
      {
        label: 'Switch Workspace…',
        accelerator: 'CommandOrControl+Shift+O',
        click: handlers.onSwitchWorkspace,
      },
      {
        label: handlers.isMac ? 'Reveal Workspace in Finder' : 'Open Workspace Folder',
        click: handlers.onOpenWorkspaceFolder,
      },
      { type: 'separator' },
      handlers.isMac ? { role: 'close' } : { role: 'quit' },
    ],
  });

  template.push({
    label: 'Edit',
    submenu: [
      { role: 'undo' },
      { role: 'redo' },
      { type: 'separator' },
      { role: 'cut' },
      { role: 'copy' },
      { role: 'paste' },
      ...(handlers.isMac
        ? ([{ role: 'pasteAndMatchStyle' }, { role: 'delete' }, { role: 'selectAll' }] as MenuItemConstructorOptions[])
        : ([{ role: 'delete' }, { type: 'separator' }, { role: 'selectAll' }] as MenuItemConstructorOptions[])),
    ],
  });

  const viewSubmenu: MenuItemConstructorOptions[] = [
    { role: 'reload' },
    { role: 'forceReload' },
    ...(handlers.isPackaged ? [] : ([{ role: 'toggleDevTools' }] as MenuItemConstructorOptions[])),
    { type: 'separator' },
    { role: 'resetZoom' },
    { role: 'zoomIn' },
    { role: 'zoomOut' },
    { type: 'separator' },
    { role: 'togglefullscreen' },
  ];
  template.push({ label: 'View', submenu: viewSubmenu });

  template.push({
    label: 'Window',
    submenu: handlers.isMac
      ? [{ role: 'minimize' }, { role: 'zoom' }, { type: 'separator' }, { role: 'front' }]
      : [{ role: 'minimize' }, { role: 'close' }],
  });

  const helpSubmenu: MenuItemConstructorOptions[] = [
    {
      label: 'Counsel OS Documentation',
      click: () => handlers.onOpenExternalUrl(DOCS_URL),
    },
    {
      label: 'Report an Issue',
      click: () => handlers.onOpenExternalUrl(ISSUES_URL),
    },
  ];
  if (handlers.onOpenNoticesFolder) {
    helpSubmenu.push(
      { type: 'separator' },
      {
        label: 'Third-Party Notices & License',
        click: handlers.onOpenNoticesFolder,
      },
    );
  }
  template.push({ role: 'help', submenu: helpSubmenu });

  return template;
}
