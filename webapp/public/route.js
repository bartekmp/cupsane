// Which view to open first, based on the URL path. `modules` is the enabled modules list.
export function viewForPath(pathname, modules) {
  const path = pathname.replace(/\/+$/, '');
  if (path === '/scan' && modules.includes('scan')) {
    return 'scan';
  }
  if (path === '/print' && modules.includes('print')) {
    return 'print';
  }
  return modules.includes('print') ? 'print' : 'scan';
}

const VIEW_PATHS = { print: '/print', history: '/print', scan: '/scan', scans: '/scan' };

// Address-bar path of a view: only the module is in the URL, not the tab.
export function pathForView(view) {
  return VIEW_PATHS[view];
}
