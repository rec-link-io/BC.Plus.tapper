(function () {
  if (window.__MYSCHOOL_SMART_BACK__) return;
  window.__MYSCHOOL_SMART_BACK__ = true;
  function goBack(event) {
    const control = event.target.closest('[data-smart-back], a.sc-back, a.back');
    if (!control) return;
    event.preventDefault();
    if (window.history.length > 1) window.history.back();
    else window.location.href = control.getAttribute('href') || '/app.html';
  }
  document.addEventListener('click', goBack);
})();
