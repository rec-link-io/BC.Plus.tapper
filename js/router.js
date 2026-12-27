const Router = (() => {
  const routes = {};
  let current = null;
  const listeners = [];
  function register(path, handler) { routes[path] = handler; }
  function navigate(path, replace = false) {
    const hash = path.startsWith('#') ? path : '#' + path;
    if (replace) location.replace(hash); else location.hash = hash;
  }
  function getPath() { return (location.hash.slice(1) || '/').split('?')[0] || '/'; }
  function resolve() {
    const path = getPath();
    current = path;
    const handler = routes[path] || routes['*'] || routes['/'];
    if (typeof handler === 'function') handler(path);
    listeners.forEach(fn => { try { fn(path); } catch (e) { console.error(e); } });
  }
  function onChange(fn) { listeners.push(fn); return () => { const i = listeners.indexOf(fn); if (i >= 0) listeners.splice(i, 1); }; }
  function start() { window.addEventListener('hashchange', resolve); resolve(); }
  return { register, navigate, getPath, onChange, start, get current() { return current; } };
})();
window.MYSCHOOLRouter = Router;
