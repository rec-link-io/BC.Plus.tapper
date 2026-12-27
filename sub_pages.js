/* ── NAV ── */
window.addEventListener("scroll", () => {
  document.getElementById("main-nav").classList.toggle("scrolled", window.scrollY > 30);
});

/* ── AUDIENCE TABS ── */
document.querySelectorAll(".aud-tab").forEach(tab => {
  tab.addEventListener("click", () => {
    document.querySelectorAll(".aud-tab").forEach(t => t.classList.remove("active"));
    document.querySelectorAll(".audience-panel").forEach(p => p.classList.remove("active"));
    tab.classList.add("active");
    document.getElementById(`aud-${tab.dataset.aud}`)?.classList.add("active");
  });
});


/* ── SCROLL REVEAL ── */
const observer = new IntersectionObserver(entries => {
  entries.forEach(e => { if(e.isIntersecting) { e.target.classList.add("up"); observer.unobserve(e.target); } });
}, { threshold: 0.1, rootMargin: "0px 0px -40px 0px" });
document.querySelectorAll(".reveal").forEach(el => observer.observe(el));

function goBack() {
  if (window.history.length > 1) {
    window.history.back();
  } else {
    window.location.href = "/index.html"; // Fallback to homepage
  }
}