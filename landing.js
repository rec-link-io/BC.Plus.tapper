import { initializeApp } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js";
import { getDatabase, ref, get } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-database.js";
import {
  initializeAppCheck,
  ReCaptchaEnterpriseProvider
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-app-check.js";

const firebaseConfig = {
  apiKey: "AIzaSyDWX7qSxZ54gZEXy3rZoBtSEXcG_YGS_pU",
  authDomain: "trustrecord-7ebd5.firebaseapp.com",
  databaseURL: "https://trustrecord-7ebd5-default-rtdb.europe-west1.firebasedatabase.app",
  projectId: "trustrecord-7ebd5",
  storageBucket: "trustrecord-7ebd5.firebasestorage.app",
  messagingSenderId: "487982905386",
  appId: "1:487982905386:web:7ccfaacb6d7b321fa8ab53"
};

const fbApp = initializeApp(firebaseConfig);

// Firebase App Check
const appCheck = initializeAppCheck(fbApp, {
  provider: new ReCaptchaEnterpriseProvider(
    "6LfnPYktAAAAAJbuibGdy5cNKpZSE7db-QHlCm_7"
  ),
  isTokenAutoRefreshEnabled: true
});

const db = getDatabase(fbApp);
const dbr = p => ref(db, p);

/* ── NAV ── */
window.addEventListener("scroll", () => {
  document.getElementById("main-nav").classList.toggle("scrolled", window.scrollY > 30);
});

/* ── HAMBURGER & MOBILE MENU ── */
const hamburger = document.getElementById("hamburger");
const mobileMenu = document.getElementById("mobile-menu");

hamburger.addEventListener("click", () => {
  const isOpen = mobileMenu.classList.toggle("open");
  hamburger.setAttribute("aria-expanded", isOpen ? "true" : "false");
  mobileMenu.setAttribute("aria-hidden", isOpen ? "false" : "true");

  const spans = hamburger.querySelectorAll("span");
  if(isOpen){
    spans[0].style.transform = "translateY(6px) rotate(45deg)";
    spans[1].style.opacity = "0";
    spans[2].style.transform = "translateY(-6px) rotate(-45deg)";
  } else {
    spans.forEach(s => { s.style.transform = ""; s.style.opacity = ""; });
  }
});

window.closeMenu = () => {
  mobileMenu.classList.remove("open");
  hamburger.setAttribute("aria-expanded", "false");
  mobileMenu.setAttribute("aria-hidden", "true");
  hamburger.querySelectorAll("span").forEach(s => { s.style.transform = ""; s.style.opacity = ""; });
};

/* Close mobile menu on ESC */
window.addEventListener("keydown", (e) => {
  if(e.key === "Escape") closeMenu();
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

/* ── LIVE STATS ── */
async function loadStats() {
  try {
    const response = await fetch('/.netlify/functions/stats');
    const result = await response.json();

    if (result.success) {
      animateCount("stat-schools", result.schools, "");
      animateCount("stat-students", result.students, "");
      animateCount("stat-results", result.results, "");
      animateCount("stat-partners", result.partners, "");
    }
  } catch (e) {
    console.error("Stats fetch failed", e);
    // fallback UI
    ["stat-schools","stat-students","stat-results","stat-partners"]
      .forEach((id,i) => {
        const el = document.getElementById(id);
        if (el) el.textContent = "—";
      });
  }
}

function animateCount(id, target, suffix=""){
  const el = document.getElementById(id);
  if(!el || target === 0){ el.textContent = "0" + suffix; return; }
  let current = 0; const steps = 48;
  const timer = setInterval(() => {
    current = Math.min(current + Math.ceil(target / steps), target);
    el.textContent = (current >= 1000 ? (current/1000).toFixed(1) + "k" : current) + suffix;
    if(current >= target){ el.textContent = (target >= 1000 ? (target/1000).toFixed(1) + "k" : target) + suffix; clearInterval(timer); }
  }, 1400 / steps);
}
loadStats();

/* ── SCROLL REVEAL ── */
const observer = new IntersectionObserver(entries => {
  entries.forEach(e => { if(e.isIntersecting) { e.target.classList.add("up"); observer.unobserve(e.target); } });
}, { threshold: 0.1, rootMargin: "0px 0px -40px 0px" });
document.querySelectorAll(".reveal").forEach(el => observer.observe(el));


let deferredPrompt = null;

// Elements (safe checks added)
const modal = document.getElementById('pwa-modal');
const installBtn = document.getElementById('pwa-install-btn');
const dismissBtn = document.getElementById('pwa-dismiss-btn');
const iosHelper = document.getElementById('ios-helper');
const iosDismiss = document.getElementById('ios-dismiss');

const PWA_STORAGE_KEY = 'pwaPromptShown';
const PWA_EXPIRE_HOURS = 24;

// Safety: prevent crashes if elements missing
if (!modal || !installBtn || !dismissBtn) {
  console.warn("PWA UI elements missing in DOM");
}

// Check if we should show prompt again
function shouldShowPrompt() {
  const last = localStorage.getItem(PWA_STORAGE_KEY);
  if (!last) return true;

  const diffHours = (Date.now() - parseInt(last, 10)) / (1000 * 60 * 60);
  return diffHours >= PWA_EXPIRE_HOURS;
}

// Detect iOS correctly
const isIos = /iphone|ipad|ipod/i.test(navigator.userAgent.toLowerCase());
const isInStandalone =
  window.navigator.standalone ||
  window.matchMedia('(display-mode: standalone)').matches;

// Show modal
function showModal() {
  if (!modal) return;

  modal.style.display = 'block';
  setTimeout(() => modal.classList.add('show'), 50);
}

// Hide modal
function hideModal() {
  if (!modal) return;

  modal.classList.remove('show');
  setTimeout(() => modal.style.display = 'none', 300);
}

// Save prompt time ONLY when shown
function markPromptShown() {
  localStorage.setItem(PWA_STORAGE_KEY, Date.now());
}

/* =========================
   ANDROID / CHROME INSTALL
========================= */
window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  deferredPrompt = e;

  if (!shouldShowPrompt()) return;

  setTimeout(() => {
    showModal();
    markPromptShown();
  }, 1200);
});

/* =========================
   INSTALL BUTTON
========================= */
if (installBtn) {
  installBtn.addEventListener('click', async () => {
    if (!deferredPrompt) {
      console.log("Install prompt not available (likely unsupported browser or already installed)");
      return;
    }

    deferredPrompt.prompt();

    const { outcome } = await deferredPrompt.userChoice;

    console.log("Install outcome:", outcome);

    deferredPrompt = null;
    hideModal();

    if (outcome === 'accepted') {
      markPromptShown();
    }
  });
}

/* =========================
   DISMISS BUTTON
========================= */
if (dismissBtn) {
  dismissBtn.addEventListener('click', hideModal);
}

/* =========================
   iOS INSTALL HELP
========================= */
if (isIos && !isInStandalone && shouldShowPrompt()) {
  setTimeout(() => {
    if (iosHelper) iosHelper.style.display = 'block';
    markPromptShown();
  }, 1500);
}

if (iosDismiss) {
  iosDismiss.addEventListener('click', () => {
    if (iosHelper) iosHelper.style.display = 'none';
  });
}

/* =========================
   AUTO HIDE ON SCROLL
========================= */
let lastScroll = 0;

window.addEventListener('scroll', () => {
  const current = window.scrollY;

  if (current > lastScroll + 50) {
    hideModal();
    if (iosHelper) iosHelper.style.display = 'none';
  }

  lastScroll = current;
});

/* =========================
   APP INSTALLED EVENT
========================= */
window.addEventListener('appinstalled', () => {
  console.log("PWA installed successfully");

  hideModal();
  if (iosHelper) iosHelper.style.display = 'none';

  markPromptShown();
});


if ("serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("sw.js")
      .then(() => console.log("Service Worker registered"))
      .catch(err => console.log("SW failed:", err));
  });
}



/* ═══════════════════════════════════════
   SCHOOLCORE PRODUCT TOUR
═══════════════════════════════════════ */

const slides = document.querySelectorAll('.tour-slide');
const dots = document.querySelectorAll('.tour-dot');

const nextBtn = document.querySelector('.next-tour');
const prevBtn = document.querySelector('.prev-tour');

let currentSlide = 0;
let autoPlay;

/* =========================
   SHOW SLIDE
========================= */

function showSlide(index){

  slides.forEach(slide=>{
    slide.classList.remove('active');
  });

  dots.forEach(dot=>{
    dot.classList.remove('active');
  });

  slides[index].classList.add('active');
  dots[index].classList.add('active');

  currentSlide = index;
}

/* =========================
   NEXT
========================= */

function nextSlide(){

  currentSlide++;

  if(currentSlide >= slides.length){
    currentSlide = 0;
  }

  showSlide(currentSlide);
}

/* =========================
   PREVIOUS
========================= */

function prevSlide(){

  currentSlide--;

  if(currentSlide < 0){
    currentSlide = slides.length - 1;
  }

  showSlide(currentSlide);
}

/* =========================
   BUTTON EVENTS
========================= */

if(nextBtn){
  nextBtn.addEventListener('click',()=>{
    nextSlide();
    restartAutoPlay();
  });
}

if(prevBtn){
  prevBtn.addEventListener('click',()=>{
    prevSlide();
    restartAutoPlay();
  });
}

/* =========================
   DOT EVENTS
========================= */

dots.forEach((dot,index)=>{

  dot.addEventListener('click',()=>{

    showSlide(index);

    restartAutoPlay();

  });

});

/* =========================
   AUTOPLAY
========================= */

function startAutoPlay(){

  autoPlay = setInterval(()=>{

    nextSlide();

  },7000);

}

function stopAutoPlay(){

  clearInterval(autoPlay);

}

function restartAutoPlay(){

  stopAutoPlay();
  startAutoPlay();

}

startAutoPlay();

/* =========================
   PAUSE ON HOVER
========================= */

const tourSlider = document.querySelector('.tour-slider');

if(tourSlider){

  tourSlider.addEventListener('mouseenter',()=>{

    stopAutoPlay();

  });

  tourSlider.addEventListener('mouseleave',()=>{

    startAutoPlay();

  });

}

/* =========================
   KEYBOARD SUPPORT
========================= */

document.addEventListener('keydown',(e)=>{

  if(e.key === 'ArrowRight'){

    nextSlide();
    restartAutoPlay();

  }

  if(e.key === 'ArrowLeft'){

    prevSlide();
    restartAutoPlay();

  }

});

/* =========================
   TOUCH SWIPE SUPPORT
========================= */

let touchStartX = 0;
let touchEndX = 0;

if(tourSlider){

  tourSlider.addEventListener('touchstart',(e)=>{

    touchStartX = e.changedTouches[0].screenX;

  });

  tourSlider.addEventListener('touchend',(e)=>{

    touchEndX = e.changedTouches[0].screenX;

    handleSwipe();

  });

}

function handleSwipe(){

  const distance = touchStartX - touchEndX;

  if(distance > 50){

    nextSlide();
    restartAutoPlay();

  }

  if(distance < -50){

    prevSlide();
    restartAutoPlay();

  }

}

/* =========================
   VISIBILITY API
========================= */

document.addEventListener('visibilitychange',()=>{

  if(document.hidden){

    stopAutoPlay();

  }else{

    startAutoPlay();

  }

});

/* =========================
   INITIALIZE
========================= */

showSlide(0);


/* =========================
   PROGRESS BAR
========================= */

const progressFill =
document.querySelector('.tour-progress-fill');

const currentStep =
document.getElementById('current-step');

function updateProgress(){

  const percent =
  ((currentSlide + 1) / slides.length) * 100;

  if(progressFill){

    progressFill.style.width =
    percent + '%';

  }

  if(currentStep){

    currentStep.textContent =
    String(currentSlide + 1).padStart(2,'0');

  }

}

/* Hook Into Existing */

const originalShowSlide = showSlide;

showSlide = function(index){

  originalShowSlide(index);

  updateProgress();

};

/* Initial */

updateProgress();

/* =========================
   SKIP TOUR
========================= */

const skipBtn =
document.querySelector('.tour-skip');

if(skipBtn){

  skipBtn.addEventListener('click',()=>{

    document
      .querySelector('.tour-footer-cta')
      ?.scrollIntoView({
        behavior:'smooth'
      });

  });

}

// ════ CONFIG ════
// Same backend as the Public Hub and Admin Panel — this widget lives inside
// the main SchoolCore project, so it uses the site's own functions path.
const API_BASE = '/.netlify/functions';
// Where a tap should take the visitor. Change to your deployed Hub URL.
const HUB_URL = 'education_hub/index.html';
const SLIDE_INTERVAL = 3000; // ms — per spec: auto-advance every 3 seconds

// Fallback so the widget isn't blank while previewing before the backend/admin
// content exists. Once /education-featured returns real articles this is unused.
const PREVIEW_SLIDES = [
  { title: 'WAEC Releases 2026 WASSCE Registration Guidelines', summary: 'Updated deadlines and required documentation for candidates.', category: 'waec', imageUrl: '' },
  { title: 'JAMB Announces UTME Registration Timeline', summary: 'Official registration calendar for the upcoming UTME cycle.', category: 'jamb', imageUrl: '' },
  { title: 'Federal Government Opens New Scholarship Window', summary: 'A new round of federal scholarships is now open for applicants.', category: 'scholarships', imageUrl: '' }
];

const CAT_LABELS = { waec: 'WAEC', neco: 'NECO', jamb: 'JAMB / UTME', nabteb: 'NABTEB', entrance: 'Common Entrance', admissions: 'Admissions', scholarships: 'Scholarships', calendar: 'School Calendar', ministry: 'Ministry', general: 'Education' };
const CAT_EMOJI = { waec: '📝', neco: '📋', jamb: '🎯', nabteb: '📊', entrance: '🏫', admissions: '🎓', scholarships: '💰', calendar: '📅', ministry: '🏛', general: '📰' };

const Widget = (() => {
  let slides = [];
  let current = 0;
  let timer = null;
  let urls = [];
  
  function escHtml(str) { if (!str) return ''; return String(str).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }
  
  async function load() {
    try {
      const res = await fetch(`${API_BASE}/education-featured?limit=6`);
      if (!res.ok) throw new Error('bad response');
      const data = await res.json();
      slides = data.articles || [];
      urls = slides.map(s => s.url || HUB_URL);
      if (!slides.length) return showEmpty();
      render();
      start();
    } catch (e) {
      console.error('Widget load error:', e);
      // Backend unreachable (e.g. previewing before Netlify Functions are deployed) — use preview content.
      slides = PREVIEW_SLIDES;
      urls = slides.map(() => HUB_URL);
      render();
      start();
    }
  }
  
  function render() {
    document.getElementById('sc-skeleton').style.display = 'none';
    const track = document.getElementById('sc-track');
    track.style.display = 'block';
    track.innerHTML = slides.map((s, i) => `
      <div class="sc-slide ${i === 0 ? 'current' : ''}" data-i="${i}">
        <div class="sc-thumb" ${s.imageUrl ? `style="background-image:url('${escHtml(s.imageUrl)}')"` : ''}>${s.imageUrl ? '' : (CAT_EMOJI[s.category] || '📰')}</div>
        <div class="sc-body">
          <div class="sc-cat">${CAT_EMOJI[s.category] || '📰'} ${CAT_LABELS[s.category] || 'Education'}</div>
          <div class="sc-headline">${escHtml(s.title)}</div>
          <div class="sc-summary">${escHtml(s.summary)}</div>
        </div>
      </div>`).join('');
    
    document.getElementById('sc-dots').innerHTML = slides.map((_, i) =>
      `<div class="sc-dot ${i === 0 ? 'active' : ''}" data-i="${i}"></div>`
    ).join('');
  }
  
  function showEmpty() {
    document.getElementById('sc-skeleton').style.display = 'none';
    document.getElementById('sc-widget').innerHTML = `
      <div class="sc-empty"><div class="sc-empty-icon">📰</div>No education news right now — check back soon.</div>`;
  }
  
  function goTo(index) {
    const track = document.getElementById('sc-track');
    const total = slides.length;
    const next = (index + total) % total;
    
    track.querySelectorAll('.sc-slide').forEach((el) => {
      const i = parseInt(el.dataset.i, 10);
      el.classList.remove('current', 'prev');
      if (i === next) el.classList.add('current');
      else if (i === current) el.classList.add('prev');
    });
    document.querySelectorAll('.sc-dot').forEach((d, i) => d.classList.toggle('active', i === next));
    current = next;
  }
  
  function start() {
    if (slides.length < 2) return; // nothing to auto-advance between
    stop();
    timer = setInterval(() => goTo(current + 1), SLIDE_INTERVAL);
  }
  
  function stop() { if (timer) clearInterval(timer);
    timer = null; }
  
  function openHub() {
    const url = urls[current] || HUB_URL;
    // If embedded in an iframe on another SchoolCore page, navigate the
    // parent tab rather than trying (and failing) to navigate inside the frame.
    try {
      if (window.top && window.top !== window.self) {
        window.top.location.href = url;
        return;
      }
    } catch (e) { /* cross-origin iframe — fall through to same-window nav */ }
    window.location.href = url;
  }
  
  // Pause on hover/focus so a reader can actually finish reading a slide.
  document.getElementById('sc-widget').addEventListener('mouseenter', stop);
  document.getElementById('sc-widget').addEventListener('mouseleave', start);
  
  return { load, openHub };
})();

Widget.load();

document.getElementById("sc-widget").addEventListener("click", () => {
    Widget.openHub();
});

/* ── Unified Day/Night Theme (global, persistent) ── */
(function initKokTheme(){
  const KEY = "kok-theme";
  function apply(theme){
    const t = (theme === "day") ? "day" : "night";
    document.documentElement.setAttribute("data-theme", t);
    try { localStorage.setItem(KEY, t); } catch(e){}
    const icon = document.getElementById("theme-toggle-icon");
    const text = document.getElementById("theme-toggle-text");
    if (icon) icon.textContent = t === "day" ? "☀" : "🌙";
    if (text) text.textContent = t === "day" ? "Day" : "Night";
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute("content", t === "day" ? "#F4F5FA" : "#04040C");
  }
  function current(){
    try { return localStorage.getItem(KEY) || "night"; } catch(e){ return "night"; }
  }
  function toggle(){
    apply(current() === "day" ? "night" : "day");
  }
  apply(current());
  const row = document.getElementById("theme-toggle-row");
  const btn = document.getElementById("theme-toggle-btn");
  if (row) {
    row.addEventListener("click", (e) => { e.preventDefault(); toggle(); });
    row.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); toggle(); } });
  }
  if (btn) btn.addEventListener("click", (e) => { e.stopPropagation(); toggle(); });
})();
