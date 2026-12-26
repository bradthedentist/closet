// OAuth redirect landing page: hand the fragment to the app via localStorage (same origin; survives the app being
// closed or sessionStorage being dropped), then return to the app. Nothing is logged; the fragment is removed from
// the address bar immediately.
(function () {
  var h = location.hash || '';
  try { if (h) localStorage.setItem('closet.oauth.return', h); } catch (e) { try { if (h) sessionStorage.setItem('closet.oauth.return', h); } catch (e2) {} }
  var back = './';
  try {
    var p = JSON.parse(localStorage.getItem('closet.oauth.pending') || sessionStorage.getItem('closet.oauth.pending') || 'null');
    if (p && typeof p.returnTo === 'string' && /^\?[A-Za-z0-9=&_-]*$/.test(p.returnTo)) back = './' + p.returnTo;
  } catch (e) {}
  location.replace(back);
})();
