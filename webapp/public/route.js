// Which view to open first. `modules` is the enabled modules list, `start` the
// module the server was asked to start in (or null). An explicit path wins.
export function viewForPath(pathname, modules, start = null) {
  const path = pathname.replace(/\/+$/, '');
  for (const module of [path.slice(1), start]) {
    if ((module === 'print' || module === 'scan') && modules.includes(module)) {
      return module;
    }
  }
  return modules.includes('print') ? 'print' : 'scan';
}
