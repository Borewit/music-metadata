// Renders mapping.json, which generate.mjs writes from the tag mappers of the library.
(async () => {
  const count = document.getElementById('count');
  let mapping;
  try {
    const response = await fetch('mapping.json');
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }
    mapping = await response.json();
  } catch (error) {
    count.textContent = `The tag mapping could not be loaded (${error.message}).`;
    return;
  }

  const search = document.getElementById('search');
  const formatsGroup = document.getElementById('formats');
  const head = document.getElementById('head');
  const rows = document.getElementById('rows');

  const formatIds = mapping.formats.map(format => format.id);
  const shown = new Set();

  /** Takes the search and the chosen tag types from the URL */
  function readUrl() {
    const params = new URLSearchParams(location.search);
    const chosen = params.get('formats');
    shown.clear();
    for (const id of chosen === null ? formatIds : chosen.split(',').filter(id => formatIds.includes(id))) {
      shown.add(id);
    }
    search.value = params.get('q') ?? '';
  }

  function updateButtons() {
    for (const button of formatsGroup.children) {
      button.setAttribute('aria-pressed', String(shown.has(button.textContent)));
    }
  }

  function element(tag, properties = {}, children = []) {
    const node = Object.assign(document.createElement(tag), properties);
    node.append(...children);
    return node;
  }

  const linkPattern = /\[([^\]]+)\]\((https?:[^)\s]+)\)/;
  const markdownPattern = new RegExp(`${linkPattern.source}|\`([^\`]+)\`|(?<!\\w)_([^_]+)_(?!\\w)`, 'g');

  /** A case-insensitive pattern of the search text, or null without search text */
  function searchPattern(text) {
    const query = text.trim();
    return query ? new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'giu') : null;
  }

  /** The text, with each occurrence of the query marked */
  function highlight(text, query) {
    if (!query) {
      return [text];
    }
    const parts = [];
    let start = 0;
    query.lastIndex = 0; // matchAll starts where the last test stopped
    for (const match of text.matchAll(query)) {
      parts.push(text.slice(start, match.index), element('mark', { textContent: match[0] }));
      start = match.index + match[0].length;
    }
    parts.push(text.slice(start));
    return parts;
  }

  /** The text of a description as shown, without the addresses of its links */
  function visibleText(text) {
    return text.replace(new RegExp(linkPattern.source, 'g'), '$1');
  }

  /** The inline Markdown of a description, as text, code, emphasis and link nodes, with the query marked */
  function markdown(text, query) {
    const nodes = [];
    let start = 0;
    for (const match of text.matchAll(markdownPattern)) {
      nodes.push(...highlight(text.slice(start, match.index), query));
      if (match[1] !== undefined) {
        nodes.push(element('a', { href: match[2] }, highlight(match[1], query)));
      } else if (match[3] !== undefined) {
        nodes.push(element('code', {}, highlight(match[3], query)));
      } else {
        nodes.push(element('em', {}, markdown(match[4], query)));
      }
      start = match.index + match[0].length;
    }
    nodes.push(...highlight(text.slice(start), query));
    return nodes;
  }

  /** The row of the common tag in the URL fragment */
  function targetRow() {
    let id;
    try {
      id = decodeURIComponent(location.hash.slice(1));
    } catch {
      return null; // A malformed fragment
    }
    const row = id ? document.getElementById(id) : null;
    // A fragment can name another element of the page, such as the search box
    return row?.parentElement === rows ? row : null;
  }

  /** Scrolls the table to the row of the common tag in the URL fragment, and marks it */
  function showTarget() {
    for (const row of rows.querySelectorAll('tr.target')) {
      row.classList.remove('target');
    }
    const row = targetRow();
    if (row) {
      row.classList.add('target');
      row.closest('.wrap').scrollTop = row.offsetTop - head.offsetHeight;
    }
  }

  function matches(tag, query, formats) {
    if (!query) {
      return true;
    }
    const found = text => {
      query.lastIndex = 0;
      return query.test(text);
    };
    return (
      found(tag.name) ||
      found(visibleText(tag.description)) ||
      formats.some(format => (tag.native[format.id] ?? []).some(found))
    );
  }

  function updateUrl() {
    const next = new URLSearchParams();
    if (search.value) {
      next.set('q', search.value);
    }
    if (shown.size !== mapping.formats.length) {
      next.set('formats', [...shown].join(','));
    }
    const query = next.toString();
    history.replaceState(null, '', `${location.pathname}${query ? `?${query}` : ''}${location.hash}`);
  }

  function render() {
    const query = searchPattern(search.value);
    const formats = mapping.formats.filter(format => shown.has(format.id));

    head.replaceChildren(
      element('th', { className: 'common', scope: 'col', textContent: 'Common tag' }),
      ...formats.map(format =>
        element('th', { scope: 'col' }, [format.id, element('small', { textContent: format.usage })])
      )
    );

    const visible = mapping.tags.filter(tag => matches(tag, query, formats));
    rows.replaceChildren(
      ...visible.map(tag =>
        element('tr', { id: tag.name }, [
          element('td', { className: 'common' }, [
            element('a', { href: `#${tag.name}` }, highlight(tag.name, query)),
            element('span', {
              className: 'n',
              textContent: tag.multiple ? 'multiple' : 'single',
              title: tag.multiple ? 'An array of values' : 'A single value'
            }),
            element('p', {}, markdown(tag.description, query))
          ]),
          ...formats.map(format => {
            const names = tag.native[format.id];
            return names
              ? element(
                  'td',
                  { className: 'native' },
                  names.map(name => element('code', {}, highlight(name, query)))
                )
              : element('td', { className: 'native empty', textContent: '–' });
          })
        ])
      )
    );
    targetRow()?.classList.add('target');
    count.textContent = `${visible.length} of ${mapping.tags.length} common tags`;
    updateUrl();
  }

  for (const format of mapping.formats) {
    const button = element('button', {
      type: 'button',
      textContent: format.id,
      title: `${format.usage}. Shift-click to show only this tag type.`
    });
    button.addEventListener('click', event => {
      if (event.shiftKey) {
        shown.clear();
        shown.add(format.id);
      } else if (shown.has(format.id)) {
        shown.delete(format.id);
      } else {
        shown.add(format.id);
      }
      updateButtons();
      render();
    });
    formatsGroup.append(button);
  }
  search.addEventListener('input', render);

  const source = 'https://github.com/Borewit/music-metadata';
  document
    .getElementById('footer')
    .append(
      'Generated from the master branch',
      ...(mapping.commit
        ? [
            ' at commit ',
            element('a', { href: `${source}/commit/${mapping.commit}`, textContent: mapping.commit.slice(0, 8) })
          ]
        : []),
      `, which may hold changes made after the release of music-metadata ${mapping.version}. `,
      element('a', { href: source, textContent: 'Source on GitHub' })
    );

  /** Shows the view of the URL: on load, and when the browser goes back or forward */
  function showUrl() {
    readUrl();
    updateButtons();
    render();
    showTarget();
  }

  window.addEventListener('popstate', showUrl);
  window.addEventListener('hashchange', showTarget);
  showUrl();
})();
