(function (global) {
  "use strict";

  const SEED = global.WWTP_SEED;
  const HAS_DOM = typeof document !== "undefined";
  const DB_NAME = "wwtp-flow-records";
  const DB_VERSION = 1;
  const RECORD_STORE = "records";
  const META_STORE = "meta";
  const META_KEY = "app";
  const SHIFT_ORDER = ["夜班", "白班", "中班"];
  const KEY_FIELD_COLS = ["BA", "AZ", "BB", "BC", "BH", "BI", "BR", "BS", "BT", "BU", "BV", "BW", "CM", "CN"];
  const DAILY_FIELD_COLS = ["AW", "BC", "BI", "BS", "BU", "BW", "CA", "CC"];
  const PREVIEW_CALC_COLS = ["BB", "BC", "BH", "BI", "BR", "BS", "CM", "CN"];

  if (!SEED) {
    if (HAS_DOM) {
      document.body.innerHTML = "<main class=\"empty-state\">缺少 seed-data.js，无法初始化页面。</main>";
    }
    return;
  }

  const FIELD_BY_COL = Object.fromEntries(SEED.fields.map((field) => [field.col, field]));
  const INPUT_FIELDS = SEED.fields.filter((field) => field.kind === "input");
  const CALC_FIELDS = SEED.fields.filter((field) => field.kind === "calculated");
  const INPUT_GROUPS = unique(INPUT_FIELDS.map((field) => field.group));
  const CALC_GROUPS = unique(CALC_FIELDS.map((field) => field.group));

  const state = {
    activeTab: "entry",
    records: [],
    meta: {},
    storageMode: "初始化中",
    selectedDate: SEED.defaultStartDate,
    selectedShift: "夜班",
    query: {
      startDate: SEED.defaultStartDate,
      endDate: "",
      shift: "all",
      fieldPreset: "key",
      search: "",
    },
  };

  function unique(values) {
    return Array.from(new Set(values.filter(Boolean)));
  }

  function cloneRecord(record) {
    return {
      id: record.id,
      date: record.date,
      shift: record.shift,
      shiftOrder: record.shiftOrder || shiftOrder(record.shift),
      rawShift: record.rawShift || record.shift,
      sourceRow: record.sourceRow || null,
      isBaseline: Boolean(record.isBaseline),
      inputs: { ...(record.inputs || {}) },
      calculated: { ...(record.calculated || {}) },
      sourceCalculated: record.sourceCalculated ? { ...record.sourceCalculated } : undefined,
      importWarnings: Array.isArray(record.importWarnings) ? [...record.importWarnings] : [],
      warnings: Array.isArray(record.warnings) ? [...record.warnings] : [],
      updatedAt: record.updatedAt || null,
    };
  }

  function seedRecords() {
    return SEED.records.map(cloneRecord);
  }

  function recordId(date, shift) {
    return `${date}|${shift}`;
  }

  function shiftOrder(shift) {
    const index = SHIFT_ORDER.indexOf(shift);
    return index >= 0 ? index + 1 : 99;
  }

  function sortRecords(records) {
    return [...records].sort((a, b) => {
      const dateCompare = String(a.date).localeCompare(String(b.date));
      if (dateCompare !== 0) return dateCompare;
      return (a.shiftOrder || shiftOrder(a.shift)) - (b.shiftOrder || shiftOrder(b.shift));
    });
  }

  function isBlank(value) {
    return value === null || value === undefined || value === "";
  }

  function toNumber(value) {
    if (isBlank(value)) return null;
    const number = Number(value);
    return Number.isFinite(number) ? number : null;
  }

  function zeroIfBlank(value) {
    const number = toNumber(value);
    return number === null ? 0 : number;
  }

  function cleanNumber(value) {
    if (value === null || value === undefined) return null;
    const number = Number(value);
    if (!Number.isFinite(number)) return null;
    if (Math.abs(number) < 1e-10) return 0;
    return Math.round(number * 1e12) / 1e12;
  }

  function input(record, col) {
    return toNumber(record?.inputs?.[col]);
  }

  function inputZero(record, col) {
    return zeroIfBlank(record?.inputs?.[col]);
  }

  function calc(record, col) {
    return toNumber(record?.calculated?.[col]);
  }

  function calcZero(record, col) {
    return zeroIfBlank(record?.calculated?.[col]);
  }

  function setCalc(record, col, value) {
    record.calculated[col] = cleanNumber(value);
  }

  function fieldLabel(col) {
    return FIELD_BY_COL[col]?.label || col;
  }

  function addWarning(record, message) {
    if (!message || record.isBaseline) return;
    if (!record.warnings) record.warnings = [];
    if (record.warnings.includes(message)) return;
    if (record.warnings.length < 12) {
      record.warnings.push(message);
    } else if (!record.warnings.includes("还有更多异常未展开显示。")) {
      record.warnings.push("还有更多异常未展开显示。");
    }
  }

  function noteBlank(record, col) {
    addWarning(record, `${fieldLabel(col)}为空，已按 0 参与计算。`);
  }

  function nonNegativeDiff(record, previous, col) {
    const currentRaw = input(record, col);
    const previousRaw = input(previous, col);
    if (currentRaw === null && previousRaw === null) return 0;
    if (currentRaw === null) noteBlank(record, col);
    const current = currentRaw === null ? 0 : currentRaw;
    const previousValue = previousRaw === null ? 0 : previousRaw;
    const diff = current - previousValue;
    if (diff < 0) {
      addWarning(record, `${fieldLabel(col)}小于上一班，差值已按 0 计算。`);
      return 0;
    }
    return diff;
  }

  function rawDiff(record, previous, col, options = {}) {
    const currentRaw = input(record, col);
    const previousRaw = input(previous, col);
    if (currentRaw === null && options.zeroWhenCurrentBlank) return 0;
    if (currentRaw === null && previousRaw !== null) noteBlank(record, col);
    if (currentRaw === null && previousRaw === null) return 0;
    const diff = (currentRaw === null ? 0 : currentRaw) - (previousRaw === null ? 0 : previousRaw);
    if (diff < 0) addWarning(record, `${fieldLabel(col)}本班差值为负。`);
    return diff;
  }

  function compositeNonNegativeDiff(record, previous, cols) {
    const current = cols.reduce((sum, col) => {
      if (input(record, col) === null && input(previous, col) !== null) noteBlank(record, col);
      return sum + inputZero(record, col);
    }, 0);
    const previousValue = cols.reduce((sum, col) => sum + inputZero(previous, col), 0);
    const diff = current - previousValue;
    if (diff < 0) {
      addWarning(record, `${cols.map(fieldLabel).join(" + ")}小于上一班，差值已按 0 计算。`);
      return 0;
    }
    return diff;
  }

  function sumCalculated(record, cols) {
    return cols.reduce((sum, col) => sum + calcZero(record, col), 0);
  }

  function sumInputCalculated(record, inputCols, calcCols) {
    const inputSum = inputCols.reduce((sum, col) => sum + inputZero(record, col), 0);
    const calcSum = calcCols.reduce((sum, col) => sum + calcZero(record, col), 0);
    return inputSum + calcSum;
  }

  function getDayRecords(records, date) {
    return records.filter((record) => !record.isBaseline && record.date === date);
  }

  function sumDayCalculated(records, date, cols) {
    return getDayRecords(records, date).reduce((total, record) => total + cols.reduce((sum, col) => sum + calcZero(record, col), 0), 0);
  }

  function calculateShiftRecord(record, previous) {
    record.calculated = {};
    record.warnings = [...(record.importWarnings || [])];
    if (record.isBaseline) return;
    if (!previous) {
      addWarning(record, "缺少上一班数据，无法准确计算差值。");
      previous = { inputs: {}, calculated: {} };
    }

    setCalc(record, "AV", nonNegativeDiff(record, previous, "K"));
    setCalc(record, "AX", nonNegativeDiff(record, previous, "AO"));
    setCalc(record, "AY", nonNegativeDiff(record, previous, "AM"));
    setCalc(record, "AZ", nonNegativeDiff(record, previous, "F"));
    setCalc(record, "BA", nonNegativeDiff(record, previous, "C"));
    setCalc(record, "BB", sumCalculated(record, ["AZ", "BA"]));

    setCalc(record, "BD", nonNegativeDiff(record, previous, "D"));
    setCalc(record, "BE", nonNegativeDiff(record, previous, "E"));
    setCalc(record, "BF", sumCalculated(record, ["BD", "BE"]));
    setCalc(record, "BG", nonNegativeDiff(record, previous, "J"));

    setCalc(record, "BJ", nonNegativeDiff(record, previous, "L"));
    setCalc(record, "BK", nonNegativeDiff(record, previous, "M"));
    setCalc(record, "BL", nonNegativeDiff(record, previous, "N"));
    setCalc(record, "BM", nonNegativeDiff(record, previous, "O"));
    setCalc(record, "BN", nonNegativeDiff(record, previous, "P"));
    setCalc(record, "BO", nonNegativeDiff(record, previous, "Q"));
    setCalc(record, "BP", nonNegativeDiff(record, previous, "R"));
    setCalc(record, "BQ", nonNegativeDiff(record, previous, "S"));

    setCalc(record, "BR", nonNegativeDiff(record, previous, "Y"));
    setCalc(record, "BT", rawDiff(record, previous, "Z", { zeroWhenCurrentBlank: true }));
    setCalc(record, "BV", nonNegativeDiff(record, previous, "T"));
    setCalc(record, "BX", nonNegativeDiff(record, previous, "AA"));
    setCalc(record, "BY", nonNegativeDiff(record, previous, "AC"));
    setCalc(record, "BZ", compositeNonNegativeDiff(record, previous, ["AB", "AD"]));
    setCalc(record, "CB", nonNegativeDiff(record, previous, "AE"));

    setCalc(record, "CD", nonNegativeDiff(record, previous, "G"));
    setCalc(record, "CE", nonNegativeDiff(record, previous, "H"));
    setCalc(record, "CF", nonNegativeDiff(record, previous, "I"));
    setCalc(record, "BH", sumCalculated(record, ["BF", "BG", "CF"]));

    setCalc(record, "CG", rawDiff(record, previous, "AF"));
    setCalc(record, "CH", rawDiff(record, previous, "AG"));
    setCalc(record, "CI", rawDiff(record, previous, "AH"));
    setCalc(record, "CJ", rawDiff(record, previous, "AI"));
    setCalc(record, "CK", rawDiff(record, previous, "AK"));
    setCalc(record, "CL", sumCalculated(record, ["CG", "CH"]) - calcZero(record, "CI"));
    if (calcZero(record, "CL") < 0) addWarning(record, `${fieldLabel("CL")}为负。`);
    setCalc(record, "CN", sumInputCalculated(record, ["CP"], ["CF", "CJ"]) - calcZero(record, "CK"));
    if (calcZero(record, "CN") < 0) addWarning(record, `${fieldLabel("CN")}为负。`);
    setCalc(record, "CM", sumCalculated(record, ["CL", "CN"]));
    if (calcZero(record, "CM") < 0) addWarning(record, `${fieldLabel("CM")}为负。`);
  }

  function calculateDailyFields(records) {
    const byDate = new Map();
    for (const record of records) {
      if (record.isBaseline) continue;
      if (!byDate.has(record.date)) byDate.set(record.date, []);
      byDate.get(record.date).push(record);
    }

    for (const dayRecords of byDate.values()) {
      dayRecords.sort((a, b) => (a.shiftOrder || 99) - (b.shiftOrder || 99));
      const summaryRecord = dayRecords[0];
      for (const record of dayRecords) {
        for (const col of DAILY_FIELD_COLS) record.calculated[col] = null;
      }

      setCalc(summaryRecord, "AW", (sumDayCalculated(records, summaryRecord.date, ["AV"]) / 0.1718) * 0.8282 + 27 * 24);
      setCalc(summaryRecord, "BC", sumDayCalculated(records, summaryRecord.date, ["AZ", "BA"]));
      setCalc(summaryRecord, "BI", sumDayCalculated(records, summaryRecord.date, ["BF", "BG", "CF"]));
      setCalc(summaryRecord, "BS", sumDayCalculated(records, summaryRecord.date, ["BR"]));
      setCalc(summaryRecord, "BU", sumDayCalculated(records, summaryRecord.date, ["BT"]));
      setCalc(summaryRecord, "BW", sumDayCalculated(records, summaryRecord.date, ["BV"]));
      setCalc(summaryRecord, "CA", sumDayCalculated(records, summaryRecord.date, ["BZ"]));
      setCalc(summaryRecord, "CC", sumDayCalculated(records, summaryRecord.date, ["CB"]));
    }
  }

  function applySourceCalculatedOverrides(records) {
    for (const record of records) {
      if (record.isBaseline || !record.sourceCalculated) continue;
      let changed = false;
      for (const field of CALC_FIELDS) {
        const expected = toNumber(record.sourceCalculated[field.col]);
        const actual = toNumber(record.calculated[field.col]);
        if (expected === null && actual === null) continue;
        if (expected !== null && (actual === null || Math.abs(expected - actual) > 0.000001)) {
          record.calculated[field.col] = cleanNumber(expected);
          changed = true;
        }
      }
      if (changed) addWarning(record, "源表计算区存在历史人工修正，初始导入已保留源表值；保存任意班次后将按网站公式重新计算。");
    }
  }

  function calculateAll(records) {
    const preserveSourceOverrides = records.every((record) => !record.updatedAt);
    const sorted = sortRecords(records.map(cloneRecord));
    for (let index = 0; index < sorted.length; index += 1) {
      calculateShiftRecord(sorted[index], sorted[index - 1]);
    }
    calculateDailyFields(sorted);
    if (preserveSourceOverrides) applySourceCalculatedOverrides(sorted);
    return sorted;
  }

  function queryRecords(filters = {}, records = state.records) {
    const startDate = filters.startDate || "";
    const endDate = filters.endDate || "";
    const shift = filters.shift || "all";
    return sortRecords(records).filter((record) => {
      if (record.isBaseline) return false;
      if (startDate && record.date < startDate) return false;
      if (endDate && record.date > endDate) return false;
      if (shift !== "all" && record.shift !== shift) return false;
      return true;
    });
  }

  function compareWithSource(records = state.records, options = {}) {
    const startDate = options.startDate || "2025-11-01";
    const endDate = options.endDate || "2025-11-04";
    const tolerance = options.tolerance || 0.000001;
    const mismatches = [];
    for (const record of records) {
      if (record.isBaseline || record.date < startDate || record.date > endDate || !record.sourceCalculated) continue;
      for (const field of CALC_FIELDS) {
        const expected = toNumber(record.sourceCalculated[field.col]);
        const actual = toNumber(record.calculated[field.col]);
        if (expected === null && actual === null) continue;
        if (expected === null || actual === null || Math.abs(expected - actual) > tolerance) {
          mismatches.push({
            id: record.id,
            col: field.col,
            label: field.label,
            expected,
            actual,
          });
        }
      }
    }
    return mismatches;
  }

  function findRecord(date, shift) {
    return state.records.find((record) => record.date === date && record.shift === shift);
  }

  function latestRecord(records = state.records) {
    const candidates = sortRecords(records).filter((record) => !record.isBaseline && hasAnyInput(record));
    return candidates[candidates.length - 1] || sortRecords(records).filter((record) => !record.isBaseline).pop() || null;
  }

  function hasAnyInput(record) {
    return INPUT_FIELDS.some((field) => toNumber(record.inputs?.[field.col]) !== null);
  }

  function firstSummaryRecordForDate(date) {
    return sortRecords(state.records).find((record) => !record.isBaseline && record.date === date && record.calculated?.BC !== null) || null;
  }

  function openDatabase() {
    return new Promise((resolve, reject) => {
      if (!global.indexedDB) {
        reject(new Error("IndexedDB unavailable"));
        return;
      }
      const request = global.indexedDB.open(DB_NAME, DB_VERSION);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(RECORD_STORE)) db.createObjectStore(RECORD_STORE, { keyPath: "id" });
        if (!db.objectStoreNames.contains(META_STORE)) db.createObjectStore(META_STORE, { keyPath: "key" });
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error || new Error("IndexedDB open failed"));
    });
  }

  function idbTransaction(mode, callback) {
    return openDatabase().then((db) => new Promise((resolve, reject) => {
      const tx = db.transaction([RECORD_STORE, META_STORE], mode);
      const result = callback(tx);
      tx.oncomplete = () => {
        db.close();
        resolve(result);
      };
      tx.onerror = () => {
        db.close();
        reject(tx.error || new Error("IndexedDB transaction failed"));
      };
    }));
  }

  function requestToPromise(request) {
    return new Promise((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error || new Error("IndexedDB request failed"));
    });
  }

  async function loadFromIndexedDb() {
    const db = await openDatabase();
    return new Promise((resolve, reject) => {
      const tx = db.transaction([RECORD_STORE, META_STORE], "readonly");
      const recordsRequest = tx.objectStore(RECORD_STORE).getAll();
      const metaRequest = tx.objectStore(META_STORE).get(META_KEY);
      tx.oncomplete = () => {
        db.close();
        resolve({
          records: recordsRequest.result || [],
          meta: metaRequest.result?.value || {},
          mode: "IndexedDB",
        });
      };
      tx.onerror = () => {
        db.close();
        reject(tx.error || new Error("IndexedDB read failed"));
      };
    });
  }

  async function saveToIndexedDb(records, meta) {
    await idbTransaction("readwrite", (tx) => {
      const recordStore = tx.objectStore(RECORD_STORE);
      recordStore.clear();
      for (const record of records) recordStore.put(record);
      tx.objectStore(META_STORE).put({ key: META_KEY, value: meta });
    });
  }

  function loadFromLocalStorage() {
    if (!global.localStorage) throw new Error("localStorage unavailable");
    const raw = global.localStorage.getItem(DB_NAME);
    if (!raw) return { records: [], meta: {}, mode: "localStorage" };
    const parsed = JSON.parse(raw);
    return {
      records: parsed.records || [],
      meta: parsed.meta || {},
      mode: "localStorage",
    };
  }

  function saveToLocalStorage(records, meta) {
    if (!global.localStorage) throw new Error("localStorage unavailable");
    global.localStorage.setItem(DB_NAME, JSON.stringify({ records, meta }));
  }

  async function loadStoredBundle() {
    try {
      return await loadFromIndexedDb();
    } catch (error) {
      try {
        return loadFromLocalStorage();
      } catch (fallbackError) {
        return { records: [], meta: {}, mode: "内存临时存储" };
      }
    }
  }

  async function saveStoredBundle(records, meta = state.meta) {
    if (state.storageMode === "IndexedDB") {
      await saveToIndexedDb(records, meta);
    } else if (state.storageMode === "localStorage") {
      saveToLocalStorage(records, meta);
    }
  }

  async function importSeedOnce() {
    const stored = await loadStoredBundle();
    state.storageMode = stored.mode;
    state.meta = stored.meta || {};
    if (!stored.records || stored.records.length === 0) {
      state.records = calculateAll(seedRecords());
      state.meta = {
        seedImportedVersion: SEED.version,
        seedImportedAt: new Date().toISOString(),
        sourceFile: SEED.sourceFile,
      };
      await saveStoredBundle(state.records, state.meta);
    } else {
      state.records = calculateAll(stored.records.map(cloneRecord));
      await saveStoredBundle(state.records, state.meta);
    }
    const latest = latestRecord();
    if (latest) {
      state.selectedDate = latest.date;
      state.selectedShift = latest.shift;
    }
    return state.records;
  }

  function saveRecordCore(record, records = state.records) {
    const normalized = cloneRecord(record);
    normalized.id = recordId(normalized.date, normalized.shift);
    normalized.shiftOrder = shiftOrder(normalized.shift);
    normalized.rawShift = normalized.rawShift || normalized.shift;
    normalized.isBaseline = Boolean(normalized.isBaseline);
    const next = records.filter((item) => item.id !== normalized.id);
    next.push(normalized);
    return calculateAll(next);
  }

  async function saveRecord(record) {
    state.records = saveRecordCore(record, state.records);
    state.meta.updatedAt = new Date().toISOString();
    await saveStoredBundle(state.records, state.meta);
    return state.records;
  }

  function recalculateFrom() {
    state.records = calculateAll(state.records);
    return state.records;
  }

  function escapeHtml(value) {
    return String(value ?? "")
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll("\"", "&quot;")
      .replaceAll("'", "&#039;");
  }

  function icon(name) {
    return `<svg class="icon" aria-hidden="true"><use href="#icon-${name}"></use></svg>`;
  }

  function formatNumber(value, options = {}) {
    const number = toNumber(value);
    if (number === null) return "";
    const maximumFractionDigits = options.maxDigits ?? (Math.abs(number) < 100 ? 2 : 1);
    return number.toLocaleString("zh-CN", {
      maximumFractionDigits,
      minimumFractionDigits: options.minDigits || 0,
    });
  }

  function rawDisplay(value) {
    const number = toNumber(value);
    if (number === null) return "";
    return Number.isInteger(number) ? String(number) : String(Math.round(number * 1000000) / 1000000);
  }

  function render() {
    if (!HAS_DOM) return;
    renderHeader();
    renderKpis();
    renderTabs();
    renderActiveView();
  }

  function renderHeader() {
    const recordCount = state.records.filter((record) => !record.isBaseline).length;
    const warningCount = state.records.reduce((sum, record) => sum + (record.warnings?.length || 0), 0);
    const subtitle = document.getElementById("app-subtitle");
    subtitle.textContent = `${SEED.sourceFile} · ${recordCount} 条班次记录 · ${state.storageMode}`;
    document.getElementById("status-strip").innerHTML = [
      `<span class="pill good">本地保存</span>`,
      `<span class="pill">${escapeHtml(state.storageMode)}</span>`,
      warningCount ? `<span class="pill warn">${warningCount} 条异常提示</span>` : `<span class="pill good">计算正常</span>`,
    ].join("");
  }

  function renderKpis() {
    const latest = latestRecord();
    const summary = latest ? firstSummaryRecordForDate(latest.date) : null;
    const cards = [
      {
        label: "最新班次",
        value: latest ? `${latest.date} ${latest.shift}` : "无",
        foot: latest?.updatedAt ? `更新 ${new Date(latest.updatedAt).toLocaleString("zh-CN")}` : "来自初始导入",
      },
      { label: "当班总来水量", value: formatNumber(latest?.calculated?.BB), foot: fieldLabel("BB") },
      { label: "当日处理量", value: formatNumber(summary?.calculated?.BI), foot: summary ? summary.date : "" },
      { label: "当日外排量", value: formatNumber(summary?.calculated?.BS), foot: fieldLabel("BS") },
      { label: "当班污泥产生量", value: formatNumber(latest?.calculated?.CM), foot: fieldLabel("CM") },
    ];
    document.getElementById("kpi-grid").innerHTML = cards.map((card) => `
      <article class="kpi-card">
        <div class="kpi-label" title="${escapeHtml(card.label)}">${escapeHtml(card.label)}</div>
        <div class="kpi-value" title="${escapeHtml(card.value || "")}">${escapeHtml(card.value || "-")}</div>
        <div class="kpi-foot" title="${escapeHtml(card.foot || "")}">${escapeHtml(card.foot || "")}</div>
      </article>
    `).join("");
  }

  function renderTabs() {
    document.querySelectorAll(".tab-button").forEach((button) => {
      button.classList.toggle("active", button.dataset.tab === state.activeTab);
    });
    document.querySelectorAll(".view").forEach((view) => {
      view.classList.toggle("active", view.id === `view-${state.activeTab}`);
    });
  }

  function renderActiveView() {
    if (state.activeTab === "entry") renderEntry();
    if (state.activeTab === "query") renderQuery();
    if (state.activeTab === "daily") renderDaily();
    if (state.activeTab === "manage") renderManage();
  }

  function currentEntryRecord() {
    return findRecord(state.selectedDate, state.selectedShift) || {
      id: recordId(state.selectedDate, state.selectedShift),
      date: state.selectedDate,
      shift: state.selectedShift,
      shiftOrder: shiftOrder(state.selectedShift),
      rawShift: state.selectedShift,
      isBaseline: false,
      inputs: {},
      calculated: {},
      importWarnings: [],
      warnings: [],
      updatedAt: null,
    };
  }

  function renderEntry() {
    const record = currentEntryRecord();
    const groups = INPUT_GROUPS.map((group, index) => {
      const fields = INPUT_FIELDS.filter((field) => field.group === group);
      return `
        <details class="field-group" ${index < 2 ? "open" : ""}>
          <summary>
            <span class="group-name">${escapeHtml(group)}</span>
            <span class="group-count">${fields.length} 项</span>
          </summary>
          <div class="input-grid">
            ${fields.map((field) => `
              <label class="field field-card">
                <span class="field-label">${escapeHtml(field.label)}</span>
                <input type="number" step="any" inputmode="decimal" data-input-col="${field.col}" value="${escapeHtml(rawDisplay(record.inputs?.[field.col]))}" />
                <span class="field-help">${escapeHtml(field.col)}${field.unit ? ` · ${field.unit}` : ""}</span>
              </label>
            `).join("")}
          </div>
        </details>
      `;
    }).join("");

    document.getElementById("view-entry").innerHTML = `
      <section class="workspace-panel">
        <div class="panel-head">
          <div class="panel-title">
            <h2>班次录入</h2>
            <p>当前记录：${escapeHtml(state.selectedDate)} ${escapeHtml(state.selectedShift)}</p>
          </div>
          <div class="toolbar">
            <label class="field">
              <span>日期</span>
              <input type="date" id="entry-date" value="${escapeHtml(state.selectedDate)}" />
            </label>
            <label class="field">
              <span>班次</span>
              <select id="entry-shift">
                ${SHIFT_ORDER.map((shift) => `<option value="${shift}" ${shift === state.selectedShift ? "selected" : ""}>${shift}</option>`).join("")}
              </select>
            </label>
            <button class="button subtle" type="button" id="copy-previous">${icon("refresh")}带入上一班</button>
            <button class="button primary" type="button" id="save-entry">${icon("save")}保存</button>
          </div>
        </div>
        <div class="entry-layout">
          <div class="field-groups">${groups}</div>
          <aside class="side-panel">
            <div class="side-section">
              <h3>计算预览</h3>
              <div class="calc-list">
                ${PREVIEW_CALC_COLS.map((col) => `
                  <div class="metric-row">
                    <span title="${escapeHtml(fieldLabel(col))}">${escapeHtml(fieldLabel(col))}</span>
                    <b>${escapeHtml(formatNumber(record.calculated?.[col]))}</b>
                  </div>
                `).join("")}
              </div>
            </div>
            <div class="side-section">
              <h3>异常提示</h3>
              ${renderWarnings(record)}
            </div>
          </aside>
        </div>
      </section>
    `;

    document.getElementById("entry-date").addEventListener("change", (event) => {
      state.selectedDate = event.target.value || state.selectedDate;
      render();
    });
    document.getElementById("entry-shift").addEventListener("change", (event) => {
      state.selectedShift = event.target.value;
      render();
    });
    document.getElementById("copy-previous").addEventListener("click", copyPreviousIntoForm);
    document.getElementById("save-entry").addEventListener("click", saveEntryFromForm);
  }

  function renderWarnings(record) {
    const warnings = record?.warnings || [];
    if (!warnings.length) return `<div class="empty-state">当前班次没有异常提示。</div>`;
    return `
      <div class="warning-list">
        ${warnings.map((warning) => `
          <div class="warning-item">${icon("warning")}<span>${escapeHtml(warning)}</span></div>
        `).join("")}
      </div>
    `;
  }

  function previousRecordFor(date, shift) {
    const target = { date, shiftOrder: shiftOrder(shift) };
    const sorted = sortRecords(state.records);
    let previous = null;
    for (const record of sorted) {
      if (record.date < target.date || (record.date === target.date && record.shiftOrder < target.shiftOrder)) {
        previous = record;
      }
    }
    return previous;
  }

  function copyPreviousIntoForm() {
    const previous = previousRecordFor(state.selectedDate, state.selectedShift);
    if (!previous) {
      showToast("没有找到上一班记录。", "warn");
      return;
    }
    document.querySelectorAll("[data-input-col]").forEach((inputEl) => {
      const col = inputEl.dataset.inputCol;
      const value = previous.inputs?.[col];
      inputEl.value = rawDisplay(value);
    });
    showToast(`已带入 ${previous.date} ${previous.shift} 的累计读数。`);
  }

  async function saveEntryFromForm() {
    const inputs = {};
    for (const field of INPUT_FIELDS) {
      const inputEl = document.querySelector(`[data-input-col="${field.col}"]`);
      const raw = inputEl ? inputEl.value.trim() : "";
      inputs[field.col] = raw === "" ? null : Number(raw);
    }
    const existing = currentEntryRecord();
    const record = {
      ...existing,
      id: recordId(state.selectedDate, state.selectedShift),
      date: state.selectedDate,
      shift: state.selectedShift,
      shiftOrder: shiftOrder(state.selectedShift),
      rawShift: existing.rawShift || state.selectedShift,
      inputs,
      updatedAt: new Date().toISOString(),
    };
    await saveRecord(record);
    showToast(`${record.date} ${record.shift} 已保存并重算。`);
    render();
  }

  function visibleFieldsForQuery() {
    const preset = state.query.fieldPreset;
    let fields;
    if (preset === "key") {
      fields = KEY_FIELD_COLS.map((col) => FIELD_BY_COL[col]).filter(Boolean);
    } else if (preset === "input") {
      fields = INPUT_FIELDS;
    } else if (preset === "calculated") {
      fields = CALC_FIELDS;
    } else if (preset === "all") {
      fields = [...INPUT_FIELDS, ...CALC_FIELDS];
    } else if (preset.startsWith("group:")) {
      const group = preset.slice("group:".length);
      fields = [...INPUT_FIELDS, ...CALC_FIELDS].filter((field) => field.group === group);
    } else {
      fields = KEY_FIELD_COLS.map((col) => FIELD_BY_COL[col]).filter(Boolean);
    }
    const search = state.query.search.trim().toLowerCase();
    if (search) {
      fields = fields.filter((field) => `${field.col} ${field.label}`.toLowerCase().includes(search));
    }
    return fields;
  }

  function renderQuery() {
    const rows = queryRecords(state.query);
    const fields = visibleFieldsForQuery();
    document.getElementById("view-query").innerHTML = `
      <section class="workspace-panel">
        <div class="panel-head">
          <div class="panel-title">
            <h2>数据查询</h2>
            <p>当前显示 ${rows.length} 条记录、${fields.length} 个字段。</p>
          </div>
          ${renderQueryFilters()}
        </div>
        ${rows.length && fields.length ? renderDataTable(rows, fields) : `<div class="empty-state">没有符合条件的数据。</div>`}
      </section>
    `;
    bindQueryFilters();
  }

  function renderQueryFilters() {
    const groupOptions = [...INPUT_GROUPS, ...CALC_GROUPS].map((group) => `<option value="group:${escapeHtml(group)}" ${state.query.fieldPreset === `group:${group}` ? "selected" : ""}>${escapeHtml(group)}</option>`).join("");
    return `
      <div class="filter-grid">
        <label class="field">
          <span>开始日期</span>
          <input type="date" id="query-start" value="${escapeHtml(state.query.startDate)}" />
        </label>
        <label class="field">
          <span>结束日期</span>
          <input type="date" id="query-end" value="${escapeHtml(state.query.endDate)}" />
        </label>
        <label class="field">
          <span>班次</span>
          <select id="query-shift">
            <option value="all" ${state.query.shift === "all" ? "selected" : ""}>全部</option>
            ${SHIFT_ORDER.map((shift) => `<option value="${shift}" ${state.query.shift === shift ? "selected" : ""}>${shift}</option>`).join("")}
          </select>
        </label>
        <label class="field">
          <span>字段</span>
          <select id="query-preset">
            <option value="key" ${state.query.fieldPreset === "key" ? "selected" : ""}>关键指标</option>
            <option value="input" ${state.query.fieldPreset === "input" ? "selected" : ""}>全部录入项</option>
            <option value="calculated" ${state.query.fieldPreset === "calculated" ? "selected" : ""}>全部计算项</option>
            <option value="all" ${state.query.fieldPreset === "all" ? "selected" : ""}>全部字段</option>
            ${groupOptions}
          </select>
        </label>
        <label class="field wide">
          <span>字段搜索</span>
          <input type="search" id="query-search" value="${escapeHtml(state.query.search)}" placeholder="输入字段名或列号" />
        </label>
      </div>
    `;
  }

  function bindQueryFilters() {
    const bindings = [
      ["query-start", "startDate"],
      ["query-end", "endDate"],
      ["query-shift", "shift"],
      ["query-preset", "fieldPreset"],
      ["query-search", "search"],
    ];
    for (const [id, key] of bindings) {
      const element = document.getElementById(id);
      element?.addEventListener("input", (event) => {
        state.query[key] = event.target.value;
        render();
      });
    }
  }

  function fieldValue(record, field) {
    if (field.kind === "input") return record.inputs?.[field.col];
    return record.calculated?.[field.col];
  }

  function renderDataTable(rows, fields) {
    return `
      <div class="table-wrap">
        <table class="data-table">
          <thead>
            <tr>
              <th class="sticky-col-1">日期</th>
              <th class="sticky-col-2">班次</th>
              <th>异常</th>
              ${fields.map((field) => `<th title="${escapeHtml(field.label)}">${escapeHtml(field.col)} · ${escapeHtml(field.label)}</th>`).join("")}
            </tr>
          </thead>
          <tbody>
            ${rows.map((record) => `
              <tr>
                <td class="sticky-col-1">${escapeHtml(record.date)}</td>
                <td class="sticky-col-2">${escapeHtml(record.shift)}</td>
                <td class="${record.warnings?.length ? "warning-cell" : ""}">${record.warnings?.length || ""}</td>
                ${fields.map((field) => {
                  const value = fieldValue(record, field);
                  return `<td class="number-cell" title="${escapeHtml(rawDisplay(value))}">${escapeHtml(formatNumber(value))}</td>`;
                }).join("")}
              </tr>
            `).join("")}
          </tbody>
        </table>
      </div>
    `;
  }

  function dailyRows() {
    const dates = unique(sortRecords(state.records).filter((record) => !record.isBaseline).map((record) => record.date));
    return dates.map((date) => {
      const summary = firstSummaryRecordForDate(date);
      const dayRecords = getDayRecords(state.records, date);
      return {
        date,
        summary,
        sludge: dayRecords.reduce((sum, record) => sum + calcZero(record, "CM"), 0),
        warningCount: dayRecords.reduce((sum, record) => sum + (record.warnings?.length || 0), 0),
      };
    });
  }

  function renderDaily() {
    const rows = dailyRows().filter((row) => row.date >= SEED.defaultStartDate);
    const latestRows = rows.slice(-14);
    const maxIncoming = Math.max(1, ...latestRows.map((row) => calcZero(row.summary, "BC")));
    document.getElementById("view-daily").innerHTML = `
      <section class="workspace-panel">
        <div class="panel-head">
          <div class="panel-title">
            <h2>日汇总/趋势</h2>
            <p>当前显示 ${rows.length} 个日期。</p>
          </div>
          <div class="toolbar">
            <button class="button" type="button" id="daily-export">${icon("download")}导出日汇总 CSV</button>
          </div>
        </div>
        <div class="daily-layout">
          ${renderDailyTable(rows)}
          <aside class="trend-panel">
            <h3>近 14 天来水趋势</h3>
            <div class="bar-list">
              ${latestRows.map((row) => {
                const value = calcZero(row.summary, "BC");
                return `
                  <div class="bar-row">
                    <span>${escapeHtml(row.date.slice(5))}</span>
                    <div class="bar-track"><div class="bar-fill" style="width:${Math.min(100, (value / maxIncoming) * 100)}%"></div></div>
                    <b>${escapeHtml(formatNumber(value))}</b>
                  </div>
                `;
              }).join("")}
            </div>
          </aside>
        </div>
      </section>
    `;
    document.getElementById("daily-export")?.addEventListener("click", () => exportCsv("daily"));
  }

  function renderDailyTable(rows) {
    const fields = [
      ["BC", "当日总来水量"],
      ["BI", "当日处理量"],
      ["BS", "当日外排量"],
      ["BU", "当日回用水量"],
      ["BW", "当日反渗透浓水回用量"],
      ["CA", "当日产腐殖酸量"],
      ["CC", "当日腐殖酸回用量"],
      ["AW", "超滤浓水回流"],
    ];
    return `
      <div class="table-wrap">
        <table class="data-table">
          <thead>
            <tr>
              <th class="sticky-col-1">日期</th>
              <th class="sticky-col-2">异常</th>
              ${fields.map(([, label]) => `<th>${escapeHtml(label)}</th>`).join("")}
              <th>污泥合计</th>
            </tr>
          </thead>
          <tbody>
            ${rows.map((row) => `
              <tr>
                <td class="sticky-col-1">${escapeHtml(row.date)}</td>
                <td class="sticky-col-2 ${row.warningCount ? "warning-cell" : ""}">${row.warningCount || ""}</td>
                ${fields.map(([col]) => `<td class="number-cell">${escapeHtml(formatNumber(row.summary?.calculated?.[col]))}</td>`).join("")}
                <td class="number-cell">${escapeHtml(formatNumber(row.sludge))}</td>
              </tr>
            `).join("")}
          </tbody>
        </table>
      </div>
    `;
  }

  function renderManage() {
    const mismatches = compareWithSource();
    document.getElementById("view-manage").innerHTML = `
      <section class="workspace-panel">
        <div class="panel-head">
          <div class="panel-title">
            <h2>数据管理</h2>
            <p>本地记录 ${state.records.filter((record) => !record.isBaseline).length} 条。</p>
          </div>
          <span class="pill ${mismatches.length ? "warn" : "good"}">源表抽样校验：${mismatches.length ? `${mismatches.length} 处差异` : "通过"}</span>
        </div>
        <div class="manage-grid">
          <section class="action-panel">
            <h3>本地备份</h3>
            <p>完整 JSON · ${state.records.length} 条记录</p>
            <div class="action-row">
              <button class="button primary" type="button" id="export-backup">${icon("download")}导出备份</button>
            </div>
          </section>
          <section class="action-panel">
            <h3>恢复备份</h3>
            <p>JSON 文件 · 覆盖当前本地记录</p>
            <div class="action-row">
              <label class="button">${icon("upload")}选择文件<input class="sr-only" id="restore-backup" type="file" accept="application/json,.json" /></label>
            </div>
          </section>
          <section class="action-panel">
            <h3>导出查询</h3>
            <p>当前查询条件 · CSV</p>
            <div class="action-row">
              <button class="button" type="button" id="export-query">${icon("download")}导出 CSV</button>
            </div>
          </section>
          <section class="action-panel">
            <h3>源表校验</h3>
            <p>2025-11-01 至 2025-11-04 · AV:CN</p>
            <div class="action-row">
              <button class="button subtle" type="button" id="show-check">${icon("search")}查看结果</button>
            </div>
          </section>
          <section class="action-panel">
            <h3>重新计算</h3>
            <p>全部班次 · AV:CN</p>
            <div class="action-row">
              <button class="button subtle" type="button" id="recalculate-all">${icon("refresh")}重新计算</button>
            </div>
          </section>
          <section class="action-panel">
            <h3>重置初始数据</h3>
            <p>Excel 初始数据 · 本地覆盖</p>
            <div class="action-row">
              <button class="button danger" type="button" id="reset-seed">${icon("refresh")}恢复初始数据</button>
            </div>
          </section>
        </div>
      </section>
    `;
    document.getElementById("export-backup")?.addEventListener("click", exportBackup);
    document.getElementById("restore-backup")?.addEventListener("change", restoreBackup);
    document.getElementById("export-query")?.addEventListener("click", () => exportCsv("query"));
    document.getElementById("show-check")?.addEventListener("click", showSourceCheck);
    document.getElementById("recalculate-all")?.addEventListener("click", async () => {
      recalculateFrom();
      state.meta.updatedAt = new Date().toISOString();
      await saveStoredBundle(state.records, state.meta);
      showToast("已完成全部记录重新计算。");
      render();
    });
    document.getElementById("reset-seed")?.addEventListener("click", resetToSeed);
  }

  function downloadText(filename, text, type) {
    const blob = new Blob([text], { type });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  }

  function exportBackup() {
    const payload = {
      version: 1,
      exportedAt: new Date().toISOString(),
      sourceFile: SEED.sourceFile,
      meta: state.meta,
      records: state.records,
    };
    downloadText(`污水处理流量备份-${new Date().toISOString().slice(0, 10)}.json`, JSON.stringify(payload, null, 2), "application/json;charset=utf-8");
    showToast("备份文件已生成。");
  }

  async function restoreBackup(event) {
    const file = event.target.files?.[0];
    if (!file) return;
    if (!confirm("恢复备份会覆盖当前浏览器里的本地记录。确定继续吗？")) {
      event.target.value = "";
      return;
    }
    try {
      const text = await file.text();
      const payload = JSON.parse(text);
      if (!Array.isArray(payload.records)) throw new Error("备份文件缺少 records。");
      state.records = calculateAll(payload.records.map(cloneRecord));
      state.meta = {
        ...(payload.meta || {}),
        restoredAt: new Date().toISOString(),
      };
      await saveStoredBundle(state.records, state.meta);
      showToast("备份已恢复。");
      render();
    } catch (error) {
      showToast(`恢复失败：${error.message}`, "danger");
    } finally {
      event.target.value = "";
    }
  }

  function rowsForCsv(mode) {
    if (mode === "daily") {
      const rows = dailyRows().filter((row) => row.date >= SEED.defaultStartDate);
      const fields = ["BC", "BI", "BS", "BU", "BW", "CA", "CC", "AW"];
      return {
        filename: `污水处理日汇总-${new Date().toISOString().slice(0, 10)}.csv`,
        header: ["日期", "异常数", ...fields.map(fieldLabel), "污泥合计"],
        rows: rows.map((row) => [row.date, row.warningCount, ...fields.map((col) => row.summary?.calculated?.[col] ?? ""), row.sludge]),
      };
    }
    const records = queryRecords(state.query);
    const fields = visibleFieldsForQuery();
    return {
      filename: `污水处理查询-${new Date().toISOString().slice(0, 10)}.csv`,
      header: ["日期", "班次", "异常数", ...fields.map((field) => `${field.col} ${field.label}`)],
      rows: records.map((record) => [record.date, record.shift, record.warnings?.length || "", ...fields.map((field) => fieldValue(record, field) ?? "")]),
    };
  }

  function csvEscape(value) {
    const text = String(value ?? "");
    if (/[\",\\n]/.test(text)) return `"${text.replaceAll("\"", "\"\"")}"`;
    return text;
  }

  function exportCsv(mode) {
    const data = rowsForCsv(mode);
    const lines = [data.header, ...data.rows].map((row) => row.map(csvEscape).join(","));
    downloadText(data.filename, `\uFEFF${lines.join("\n")}`, "text/csv;charset=utf-8");
    showToast("CSV 文件已生成。");
  }

  function showSourceCheck() {
    const mismatches = compareWithSource();
    if (!mismatches.length) {
      showToast("源表抽样校验通过。");
      return;
    }
    const top = mismatches.slice(0, 5).map((item) => `${item.id} ${item.col}: 源表 ${item.expected} / 当前 ${item.actual}`).join("\n");
    alert(`发现 ${mismatches.length} 处差异，前 5 项：\n${top}`);
  }

  async function resetToSeed() {
    if (!confirm("这会清空当前浏览器里的本地记录，并恢复 Excel 初始导入数据。确定继续吗？")) return;
    state.records = calculateAll(seedRecords());
    state.meta = {
      seedImportedVersion: SEED.version,
      seedImportedAt: new Date().toISOString(),
      sourceFile: SEED.sourceFile,
    };
    await saveStoredBundle(state.records, state.meta);
    const latest = latestRecord();
    if (latest) {
      state.selectedDate = latest.date;
      state.selectedShift = latest.shift;
    }
    showToast("已恢复初始导入数据。");
    render();
  }

  function showToast(message, tone = "normal") {
    if (!HAS_DOM) return;
    const region = document.getElementById("toast-region");
    const toast = document.createElement("div");
    toast.className = `toast ${tone === "warn" ? "warn" : tone === "danger" ? "danger" : ""}`;
    toast.textContent = message;
    region.appendChild(toast);
    setTimeout(() => toast.remove(), 4200);
  }

  function bindGlobalEvents() {
    document.querySelectorAll(".tab-button").forEach((button) => {
      button.addEventListener("click", () => {
        state.activeTab = button.dataset.tab;
        render();
      });
    });
  }

  async function init() {
    bindGlobalEvents();
    await importSeedOnce();
    render();
  }

  global.WWTP_APP_CORE = {
    calculateAll,
    compareWithSource,
    importSeedOnce,
    queryRecords,
    saveRecord,
    saveRecordCore,
    recalculateFrom,
    seedRecords,
    state,
  };

  if (HAS_DOM) {
    document.addEventListener("DOMContentLoaded", () => {
      init().catch((error) => {
        console.error(error);
        document.body.innerHTML = `<main class="empty-state">初始化失败：${escapeHtml(error.message)}</main>`;
      });
    });
  }
})(globalThis);
