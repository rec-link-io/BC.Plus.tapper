/**
 * Student calculator — scores, percentage, GPA / CGPA (4.0 & 5.0 scales)
 */
(function () {
  function mount(el) {
    if (!el) return;
    el.innerHTML = `
      <div class="calc-box">
        <div class="calc-tabs">
          <button type="button" class="calc-tab active" data-tab="pct">Percentage</button>
          <button type="button" class="calc-tab" data-tab="avg">Average</button>
          <button type="button" class="calc-tab" data-tab="gpa">GPA / CGPA</button>
          <button type="button" class="calc-tab" data-tab="grade">Grade</button>
        </div>
        <div class="calc-panel" id="calc-pct">
          <label class="calc-label">Score</label>
          <input class="input calc-input" id="pct-score" type="number" inputmode="decimal" placeholder="e.g. 72" />
          <label class="calc-label">Out of</label>
          <input class="input calc-input" id="pct-total" type="number" inputmode="decimal" placeholder="e.g. 100" value="100" />
          <button type="button" class="btn btn-primary btn-sm calc-run" id="pct-run" style="width:100%;margin-top:10px">Calculate</button>
          <div class="calc-result" id="pct-out">—</div>
        </div>
        <div class="calc-panel hidden" id="calc-avg">
          <label class="calc-label">Scores (comma separated)</label>
          <input class="input calc-input" id="avg-scores" type="text" placeholder="e.g. 70, 85, 62, 90" />
          <button type="button" class="btn btn-primary btn-sm calc-run" id="avg-run" style="width:100%;margin-top:10px">Calculate average</button>
          <div class="calc-result" id="avg-out">—</div>
        </div>
        <div class="calc-panel hidden" id="calc-gpa">
          <label class="calc-label">Scale</label>
          <select class="input calc-input" id="gpa-scale">
            <option value="5">5.0 (common in Nigeria)</option>
            <option value="4">4.0</option>
          </select>
          <label class="calc-label">Grades + credit units (e.g. A:3, B:2, C:3)</label>
          <input class="input calc-input" id="gpa-entries" type="text" placeholder="A:3, B:2, C:3" />
          <button type="button" class="btn btn-primary btn-sm calc-run" id="gpa-run" style="width:100%;margin-top:10px">Calculate GPA</button>
          <div class="calc-result" id="gpa-out">—</div>
          <p class="text-xs text-muted" style="margin-top:8px">5.0: A=5 B=4 C=3 D=2 E=1 F=0 · 4.0: A=4 B=3 C=2 D=1 F=0</p>
        </div>
        <div class="calc-panel hidden" id="calc-grade">
          <label class="calc-label">Score (0–100)</label>
          <input class="input calc-input" id="grade-score" type="number" inputmode="decimal" placeholder="e.g. 68" />
          <button type="button" class="btn btn-primary btn-sm calc-run" id="grade-run" style="width:100%;margin-top:10px">Get grade</button>
          <div class="calc-result" id="grade-out">—</div>
        </div>
      </div>`;

    el.querySelectorAll('.calc-tab').forEach(tab => {
      tab.addEventListener('click', () => {
        el.querySelectorAll('.calc-tab').forEach(t => t.classList.remove('active'));
        tab.classList.add('active');
        el.querySelectorAll('.calc-panel').forEach(p => p.classList.add('hidden'));
        const panel = el.querySelector('#calc-' + tab.dataset.tab);
        if (panel) panel.classList.remove('hidden');
      });
    });

    el.querySelector('#pct-run')?.addEventListener('click', () => {
      const s = parseFloat(el.querySelector('#pct-score').value);
      const t = parseFloat(el.querySelector('#pct-total').value) || 100;
      const out = el.querySelector('#pct-out');
      if (isNaN(s) || t <= 0) { out.textContent = 'Enter valid numbers'; return; }
      const pct = (s / t) * 100;
      out.textContent = pct.toFixed(2) + '%';
    });

    el.querySelector('#avg-run')?.addEventListener('click', () => {
      const raw = el.querySelector('#avg-scores').value;
      const nums = raw.split(/[,\s]+/).map(Number).filter(n => !isNaN(n));
      const out = el.querySelector('#avg-out');
      if (!nums.length) { out.textContent = 'Enter at least one score'; return; }
      const avg = nums.reduce((a, b) => a + b, 0) / nums.length;
      out.textContent = avg.toFixed(2) + ' (from ' + nums.length + ' scores)';
    });

    el.querySelector('#gpa-run')?.addEventListener('click', () => {
      const scale = el.querySelector('#gpa-scale').value;
      const raw = el.querySelector('#gpa-entries').value;
      const out = el.querySelector('#gpa-out');
      const map5 = { A: 5, B: 4, C: 3, D: 2, E: 1, F: 0 };
      const map4 = { A: 4, B: 3, C: 2, D: 1, F: 0, E: 0 };
      const map = scale === '4' ? map4 : map5;
      let points = 0, credits = 0;
      raw.split(',').forEach(part => {
        const m = part.trim().match(/^([A-Fa-f])\s*[:=]?\s*(\d+(?:\.\d+)?)$/);
        if (!m) return;
        const g = m[1].toUpperCase();
        const c = parseFloat(m[2]);
        if (map[g] == null || isNaN(c)) return;
        points += map[g] * c;
        credits += c;
      });
      if (!credits) { out.textContent = 'Use format A:3, B:2, C:3'; return; }
      out.textContent = (points / credits).toFixed(2) + ' GPA · ' + credits + ' units';
    });

    el.querySelector('#grade-run')?.addEventListener('click', () => {
      const s = parseFloat(el.querySelector('#grade-score').value);
      const out = el.querySelector('#grade-out');
      if (isNaN(s) || s < 0 || s > 100) { out.textContent = 'Enter 0–100'; return; }
      let g = 'F', remark = 'Fail';
      if (s >= 75) { g = 'A'; remark = 'Excellent'; }
      else if (s >= 65) { g = 'B'; remark = 'Very good'; }
      else if (s >= 55) { g = 'C'; remark = 'Good'; }
      else if (s >= 45) { g = 'D'; remark = 'Pass'; }
      else if (s >= 40) { g = 'E'; remark = 'Fair'; }
      out.textContent = g + ' — ' + remark;
    });
  }

  window.MYSCHOOLCalculator = { mount };
})();
