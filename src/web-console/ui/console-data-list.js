import { focusItem, nextIndex, plainKey, shortcutAllowed } from './keyboard-nav.js';

const SEARCH_DELAY_MS = 600;

export function element(tag, className = '', text = '') {
  const node = document.createElement(tag);
  node.className = className;
  node.textContent = text;
  return node;
}

export function button(label, onClick) {
  const node = element('button', 'btn btn-ghost', label);
  node.type = 'button';
  node.addEventListener('click', onClick);
  return node;
}

function labelled(text, input) {
  const label = element('label', 'data-list-label', text);
  label.append(input);
  return label;
}

function select(options) {
  const input = element('select');
  for (const [value, label] of options) {
    const option = element('option', '', label);
    option.value = value;
    input.append(option);
  }
  return input;
}

// NFC can combine characters, and lowercasing İ produces two code units.
// Map matches back to the original graphemes without rewriting audit text.
function sourceRanges(text) {
  const ranges = [];
  for (const { segment, index } of new Intl.Segmenter().segment(text)) {
    const range = { start: index, end: index + segment.length };
    const length = segment.normalize('NFC').toLowerCase().length;
    for (let i = 0; i < length; i++) ranges.push(range);
  }
  return ranges;
}

/** Match literal text only. Neither the needle nor the value is markup. */
function highlight(value, needle) {
  const text = String(value ?? '');
  if (!needle) return document.createTextNode(text);
  const normalized = text.normalize('NFC');
  const lower = normalized.toLowerCase();
  let index = lower.indexOf(needle);
  if (index < 0) return document.createTextNode(text);
  const fragment = document.createDocumentFragment();
  const ranges = normalized === text && lower.length === text.length ? null : sourceRanges(text);
  let start = 0;
  while (index >= 0) {
    const next = index + needle.length;
    const from = ranges ? ranges[index].start : index;
    const to = ranges ? ranges[next - 1].end : next;
    if (from >= start) {
      fragment.append(text.slice(start, from), element('mark', '', text.slice(from, to)));
      start = to;
    }
    index = lower.indexOf(needle, next);
  }
  fragment.append(text.slice(start));
  return fragment;
}

function facetInput({ options, type = 'text', maxLength = 200 }) {
  if (options) return select([['', 'All'], ...options.map(value => [value, value])]);
  const input = element('input');
  input.type = type;
  input.maxLength = maxLength;
  if (type === 'datetime-local') input.step = '1';
  return input;
}

function pager(list, position) {
  const nav = element('nav', `data-list-pager data-list-${position}`);
  nav.setAttribute('aria-label', `${list.config.label} pages (${position})`);
  const range = element('span', 'data-list-range');
  if (position === 'top') range.setAttribute('aria-live', 'polite');
  const first = button('First', () => list.go(1));
  const prev = button('Previous', () => list.go(list.page - 1));
  const next = button('Next', () => list.go(list.page + 1));
  const jump = element('input');
  jump.type = 'number';
  jump.min = '1';
  jump.max = '9999999';
  const form = element('form');
  const go = element('button', 'btn btn-ghost', 'Go');
  go.type = 'submit';
  form.append(labelled('Page', jump), go);
  form.addEventListener('submit', event => {
    event.preventDefault();
    list.go(jump.valueAsNumber);
  });
  const size = select(list.config.pageSizes.map(value => [value, value]));
  size.addEventListener('change', () => {
    list.limit = Number(size.value);
    list.resetPage();
  });
  nav.append(range, first, prev, form, next, labelled('Rows', size));
  return {
    nav,
    update(count, busy) {
      const offset = (list.page - 1) * list.limit;
      range.textContent = count ? `${offset + 1}–${offset + count} · Page ${list.page}` : `Page ${list.page}`;
      first.disabled = prev.disabled = busy || list.page === 1;
      next.disabled = busy || !list.hasNext;
      go.disabled = jump.disabled = busy;
      jump.value = String(list.page);
      size.value = String(list.limit);
    },
  };
}

/**
 * Columns supply { key, label, value?(item), className?(item) }. All values
 * are text. fetchPage receives { page, limit, cursor, sortBy, sortDir, q,
 * filters, signal } and returns { items, page: { next_cursor } }. The cursor
 * anchors the current result set even for an arbitrary numbered jump.
 * renderDetail(item, signal, highlight) returns a node or a promise of one.
 * renderAction(item) returns an optional button, only triggered explicitly.
 * Selection is opt-in, keyed by stable item IDs across pages.
 */
export class ConsoleDataList {
  constructor(container, config) {
    this.config = { pageSizes: [10, 25, 50, 100], filterFacets: [], empty: 'No records yet.', ...config };
    this.limit = config.pageSize ?? (this.config.pageSizes.includes(50) ? 50 : this.config.pageSizes[0]);
    this.page = 1;
    this.sortBy = config.sortableFields[0];
    this.sortDir = config.sortDir ?? 'desc';
    this.selected = new Set();
    this.root = element('section', 'data-list');
    this.chips = element('div', 'data-list-chips');
    this.status = element('div', 'data-list-status');
    this.status.setAttribute('role', 'status');
    this.viewport = element('div', 'data-list-viewport');
    this.table = element('table');
    this.table.setAttribute('aria-label', config.label);
    this.body = this.table.createTBody();
    this.buildHeaders();
    this.viewport.append(this.table);
    this.pagers = [pager(this, 'top'), pager(this, 'bottom')];
    const frame = element('div', 'data-list-frame');
    frame.append(this.pagers[0].nav, this.viewport, this.pagers[1].nav);
    this.root.append(this.buildToolbar(), this.chips, this.status, frame);
    this.root.addEventListener('keydown', event => this.onKey(event));
    this.inputs.get('q').input.placeholder = 'Search all records';
    container.append(this.root);
    // The admin band scrolls away. Only the sticky header covers the pager,
    // and its rows wrap differently as the controls and viewport change.
    const header = document.querySelector('.site-header');
    if (header && typeof ResizeObserver !== 'undefined') {
      this.headerObserver = new ResizeObserver(() => {
        this.root.style.setProperty('--data-list-header-height', `${header.getBoundingClientRect().height}px`);
      });
      this.headerObserver.observe(header, { box: 'border-box' });
    }
  }

  activate() {
    if (!this.rows && !this.controller && !this.pending) this.resetPage();
  }

  destroy() {
    clearTimeout(this.timer);
    this.pending = null;
    this.controller?.abort();
    this.closeDetail();
    this.headerObserver?.disconnect();
    this.root.remove();
    this.selected.clear();
  }

  buildToolbar() {
    const tools = element('div', 'data-list-tools');
    const facets = element('div', 'data-list-tools data-list-facets');
    this.inputs = new Map();
    const search = { key: 'q', type: 'search', label: 'Search' };
    for (const facet of [search, ...this.config.filterFacets]) {
      const input = facetInput(facet);
      input.name = facet.key;
      if (['text', 'search'].includes(input.type)) {
        this.bindSearch(input);
      } else {
        input.addEventListener('change', () => this.resetPage());
      }
      this.inputs.set(facet.key, { input, label: facet.label });
      const group = facet.key === 'q' ? tools : facets;
      group.append(labelled(facet.label, input));
    }
    this.field = select([['', 'None'], ...this.config.columns.map(({ key, label }) => [key, label])]);
    this.field.addEventListener('change', () => this.highlightField(this.field.value));
    tools.append(labelled('Highlight', this.field), button('Reset', () => {
      for (const { input } of this.inputs.values()) input.value = '';
      this.highlightField('');
      this.resetPage();
    }), button('Refresh', () => this.resetPage()));
    const toolbar = document.createDocumentFragment();
    toolbar.append(tools, facets);
    return toolbar;
  }

  bindSearch(input) {
    input.enterKeyHint = 'search';
    input.addEventListener('compositionstart', () => clearTimeout(this.timer));
    input.addEventListener('compositionend', () => this.resetPage(SEARCH_DELAY_MS));
    input.addEventListener('input', event => {
      if (!event.isComposing) this.resetPage(SEARCH_DELAY_MS);
    });
    input.addEventListener('keydown', event => {
      if (event.key !== 'Enter' || event.shiftKey || !plainKey(event) || !this.timer) return;
      event.preventDefault();
      this.flushPage();
    });
  }

  readFilters() {
    this.chips.replaceChildren();
    this.filters = {};
    for (const [key, { label, input }] of this.inputs) {
      const value = input.value.trim().normalize('NFC');
      if (key === 'q') {
        this.q = value;
        this.needle = value.toLowerCase();
      }
      if (!value) continue;
      if (key !== 'q') this.filters[key] = input.type === 'datetime-local' ? new Date(value).toISOString() : value;
      const remove = button(`${label} · ${value} ×`, () => {
        input.value = '';
        input.focus({ preventScroll: true });
        this.resetPage();
      });
      remove.setAttribute('aria-label', `Remove ${label} filter ${value}`);
      this.chips.append(remove);
    }
  }

  buildHeaders() {
    const header = this.table.createTHead().insertRow();
    if (this.config.selectable) header.append(element('th', 'data-list-check', 'Select'));
    for (const { key, label } of this.config.columns) {
      const th = element('th', '', label);
      th.scope = 'col';
      th.dataset.field = key;
      if (this.config.sortableFields.includes(key)) {
        const toggle = button(label, () => {
          this.sortDir = this.sortBy === key && this.sortDir === 'asc' ? 'desc' : 'asc';
          this.sortBy = key;
          this.resetPage();
        });
        th.replaceChildren(toggle);
      }
      header.append(th);
    }
    if (this.config.renderDetail) header.append(element('th', 'data-list-action', 'Details'));
    if (this.config.renderAction) header.append(element('th', 'data-list-action', 'Action'));
  }

  highlightField(key) {
    this.field.value = key;
    for (const cell of this.table.querySelectorAll('[data-field]')) {
      cell.classList.toggle('is-highlighted', cell.dataset.field === key);
    }
  }

  applyFilters(filters) {
    for (const [key, { input }] of this.inputs) input.value = filters[key] ?? '';
    this.resetPage();
  }

  resetPage(delay = 0) {
    this.cursor = null;
    this.hasNext = false;
    this.readFilters();
    for (const th of this.table.querySelectorAll('th[data-field]')) {
      if (th.dataset.field !== this.sortBy) th.removeAttribute('aria-sort');
      else th.setAttribute('aria-sort', this.sortDir === 'asc' ? 'ascending' : 'descending');
    }
    this.go(1, false, delay);
  }

  go(page, focus = false, delay = 0) {
    if (!Number.isInteger(page) || page < 1 || page > 9999999) return;
    clearTimeout(this.timer);
    this.closeDetail();
    this.page = page;
    this.pending = { focus };
    this.body.inert = true;
    this.status.textContent = 'Loading records…';
    this.status.classList.remove('is-error');
    this.table.setAttribute('aria-busy', 'true');
    this.pagers.forEach(bar => bar.update(0, true));
    if (delay) this.timer = setTimeout(() => this.flushPage(), delay);
    else this.flushPage();
  }

  // Aborting a fetch cannot stop a scan already running on the server.
  // Let it finish, then send only the latest settled request.
  flushPage() {
    clearTimeout(this.timer);
    this.timer = null;
    if (this.controller || !this.pending) return;
    const { focus } = this.pending;
    this.pending = null;
    this.controller = new AbortController();
    void this.load(this.controller.signal, focus);
  }

  async load(signal, focus) {
    const { page, limit, cursor, sortBy, sortDir, q, filters } = this;
    try {
      const result = await this.config.fetchPage({ page, limit, cursor, sortBy, sortDir, q, filters, signal });
      if (signal.aborted || this.pending) return;
      this.hasNext = Boolean(result.page.next_cursor);
      this.cursor = result.page.next_cursor ?? cursor;
      this.body.inert = false;
      this.showRows(result.items, focus);
    } catch (error) {
      if (signal.aborted || this.pending) return;
      this.hasNext = false;
      this.rows = [];
      this.body.replaceChildren();
      this.body.inert = false;
      this.status.classList.add('is-error');
      this.status.textContent = error?.message || 'These records could not be loaded.';
    } finally {
      this.controller = null;
      if (!signal.aborted) this.finishPage();
    }
  }

  finishPage() {
    if (this.pending) {
      if (!this.timer) this.flushPage();
      return;
    }
    this.table.setAttribute('aria-busy', 'false');
    this.pagers.forEach(bar => bar.update(this.rows.length, false));
  }

  showRows(items, focus) {
    this.rows = items.map((item, index) => this.makeRow(item, index));
    this.body.replaceChildren(...this.rows);
    this.viewport.scrollTop = 0;
    this.highlightField(this.field.value);
    this.status.textContent = '';
    if (!items.length) {
      this.status.textContent = this.emptyMessage();
    } else if (focus) {
      focusItem(this.rows[0]);
    }
  }

  emptyMessage() {
    if (this.page > 1) return 'No records on this page. Choose First or enter a lower page number.';
    return this.chips.childElementCount ? 'No matches. Change the filters or reset to see all records.' : this.config.empty;
  }

  makeRow(item, index) {
    const row = element('tr', 'data-list-row');
    row.tabIndex = index === 0 ? 0 : -1;
    row.setAttribute('aria-keyshortcuts', 'ArrowUp ArrowDown Enter Space Escape PageUp PageDown');
    row.addEventListener('focus', () => {
      for (const other of this.rows) other.tabIndex = other === row ? 0 : -1;
    });
    if (this.config.selectable) this.addSelection(row, item, index);
    for (const column of this.config.columns) {
      const cell = row.insertCell();
      cell.dataset.field = column.key;
      const value = column.value ? column.value(item) : item[column.key];
      const content = element('span', column.className?.(item));
      content.append(highlight(value ?? '—', this.needle));
      cell.append(content);
    }
    row.addEventListener('click', event => {
      if (event.target.closest('button, input')) return;
      const field = event.target.closest('td')?.dataset.field;
      if (field) this.highlightField(field);
      row.querySelector('button[aria-expanded]')?.click();
    });
    if (this.config.renderDetail) this.addDisclosure(row, item);
    if (this.config.renderAction) {
      const cell = row.insertCell();
      const action = this.config.renderAction(item);
      if (action) cell.append(action);
    }
    return row;
  }

  addSelection(row, item, index) {
    const check = element('input');
    check.type = 'checkbox';
    check.tabIndex = -1;
    check.setAttribute('aria-label', `Select row ${index + 1}`);
    check.checked = this.selected.has(item.id);
    row.classList.toggle('is-selected', check.checked);
    check.addEventListener('click', event => {
      event.stopPropagation();
      if (check.checked) this.selected.add(item.id);
      else this.selected.delete(item.id);
      row.classList.toggle('is-selected', check.checked);
      row.focus({ preventScroll: true });
      this.config.onSelectionChange?.(new Set(this.selected));
    });
    row.insertCell().append(check);
  }

  addDisclosure(row, item) {
    const open = button('Open', () => this.toggleDetail(row, item, open));
    open.tabIndex = -1;
    open.setAttribute('aria-expanded', 'false');
    row.insertCell().append(open);
  }

  closeDetail(focus = false) {
    if (!this.detail) return;
    const { controller, row, open, detail } = this.detail;
    controller.abort();
    detail.remove();
    open.textContent = 'Open';
    open.setAttribute('aria-expanded', 'false');
    row.classList.remove('is-open');
    this.detail = null;
    if (focus) focusItem(row);
  }

  toggleDetail(row, item, open) {
    row.focus({ preventScroll: true });
    if (this.detail?.row === row) {
      this.closeDetail();
      return;
    }
    const top = row.getBoundingClientRect().top;
    this.closeDetail();
    const { detail, cell } = this.mountDetail(row);
    cell.setAttribute('aria-live', 'polite');
    cell.textContent = 'Loading record…';
    open.textContent = 'Close';
    open.setAttribute('aria-expanded', 'true');
    row.classList.add('is-open');
    this.viewport.scrollTop += row.getBoundingClientRect().top - top;
    const controller = new AbortController();
    this.detail = { controller, detail, row, open };
    void this.loadDetail(item, cell, controller.signal);
  }

  mountDetail(row) {
    if (this.config.drawer) {
      const detail = element('aside', 'data-list-drawer');
      detail.setAttribute('aria-label', this.config.label + ' detail');
      const cell = element('div');
      detail.append(button('Close details', () => this.closeDetail(true)), cell);
      this.viewport.after(detail);
      return { detail, cell };
    }
    const detail = element('tr', 'data-list-detail');
    const cell = detail.insertCell();
    cell.colSpan = row.cells.length;
    row.after(detail);
    return { detail, cell };
  }

  async loadDetail(item, cell, signal) {
    const needle = this.needle;
    try {
      const content = await this.config.renderDetail(item, signal, value => highlight(value, needle));
      if (!signal.aborted) cell.replaceChildren(content);
    } catch (error) {
      if (!signal.aborted) cell.textContent = error?.message || 'This record could not be opened.';
    }
  }

  onKey(event) {
    if (this.body.inert || !shortcutAllowed(event)) return;
    const row = event.target.closest('.data-list-row');
    if (event.key === 'Escape' && this.detail) {
      event.preventDefault();
      this.closeDetail(true);
    } else if (event.key === 'PageDown' || event.key === 'PageUp') {
      event.preventDefault();
      const next = event.key === 'PageDown';
      if (next ? this.hasNext : this.page > 1) this.go(this.page + (next ? 1 : -1), Boolean(row));
    } else if (row) {
      this.rowKey(event, row);
    }
  }

  rowKey(event, row) {
    if (event.target.closest('button')) return;
    const index = nextIndex(event.key, this.rows.indexOf(row), this.rows.length);
    if (index >= 0) {
      event.preventDefault();
      focusItem(this.rows[index]);
    } else if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      const selectRow = event.key === ' ' && this.config.selectable;
      row.querySelector(selectRow ? 'input' : 'button[aria-expanded]')?.click();
    }
  }
}
