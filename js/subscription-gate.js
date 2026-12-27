/**
 * Optional: include on public website pages.
 * If school has subscriptionStatus EXPIRED, show renew message.
 * Relies on websiteSchools/{slug}.subscriptionStatus written by subscription engine.
 */
(function () {
  window.WebsiteSubscriptionGate = {
    isActive: function (school) {
      if (!school) return false;
      var s = school.subscriptionStatus || school.status;
      return s === "ACTIVE" || s === "EXPIRING" || !s;
    },
    renderExpiredBanner: function (school, targetEl) {
      if (!targetEl || this.isActive(school)) return;
      targetEl.innerHTML =
        '<div class="sub-expired" style="background:#7f1d1d;color:#fff;padding:12px 16px;text-align:center">' +
        "<strong>Website Subscription Expired</strong><br/>" +
        "This school website is currently inactive. Renew the subscription to reactivate it." +
        "</div>";
    },
  };
})();
