(() => {
  'use strict';

  const defaults = {
    save: { key: 'Enter', meta: true, ctrl: false, alt: false, shift: false },
    navigate: { key: 'Enter', meta: false, ctrl: false, alt: false, shift: false },
    edit: { key: 'e', meta: false, ctrl: false, alt: false, shift: false },
    link: { key: 'g', meta: false, ctrl: false, alt: true, shift: false },
    delete: { key: 'd', meta: true, ctrl: false, alt: false, shift: false },
    back: { key: 'd', meta: false, ctrl: false, alt: false, shift: false },
    previousDay: { key: 'ArrowLeft', meta: false, ctrl: false, alt: false, shift: true },
    nextDay: { key: 'ArrowRight', meta: false, ctrl: false, alt: false, shift: true }
  };
  // Shortcuts sharing one feature toggle.
  const featureOf = action => action === 'previousDay' || action === 'nextDay' ? 'day' : action;
  const keyLabels = { ' ': 'Space', ArrowLeft: '←', ArrowRight: '→', ArrowUp: '↑', ArrowDown: '↓' };
  const modifierKeys = new Set(['Meta', 'Control', 'Alt', 'Shift', 'AltGraph', 'CapsLock', 'Unidentified', 'Dead']);
  function valid(value) {
    return value && typeof value.key === 'string' && value.key.length > 0 &&
      !modifierKeys.has(value.key) && value.key !== 'Escape' &&
      ['meta', 'ctrl', 'alt', 'shift'].every(key => typeof value[key] === 'boolean');
  }
  function normalize(value) {
    return Object.fromEntries(Object.entries(defaults).map(([action, fallback]) =>
      [action, valid(value?.[action]) ? value[action] : { ...fallback }]));
  }
  function fromEvent(event) {
    // macOS Option turns letters and digits into symbols (Option + G types ©), so use the physical key instead.
    const physical = event.altKey && !/^[a-z0-9]$/i.test(event.key) && /^(?:Key|Digit)([A-Z0-9])$/.exec(event.code)?.[1];
    return { key: physical ? physical.toLowerCase() : event.key.length === 1 ? event.key.toLowerCase() : event.key,
      meta: event.metaKey, ctrl: event.ctrlKey, alt: event.altKey, shift: event.shiftKey };
  }
  function matches(event, shortcut) {
    const actual = fromEvent(event);
    // Option shortcuts saved by older versions stored the typed symbol.
    return ['meta', 'ctrl', 'alt', 'shift'].every(key => actual[key] === shortcut[key]) &&
      (actual.key === shortcut.key || event.key.toLowerCase() === shortcut.key);
  }
  function label(shortcut) {
    return [shortcut.meta && 'Cmd', shortcut.ctrl && 'Ctrl', shortcut.alt && 'Alt', shortcut.shift && 'Shift',
      keyLabels[shortcut.key] ||
        (shortcut.key.length === 1 ? shortcut.key.toUpperCase() : shortcut.key)].filter(Boolean).join(' + ');
  }
  function normalizeFeatures(value) {
    return Object.fromEntries(['links', 'copy', 'recurring', ...new Set(Object.keys(defaults).map(featureOf))].map(key => [key, value?.[key] !== false]));
  }
  globalThis.ProtonCalentterShortcuts = { defaults, normalize, normalizeFeatures, featureOf, fromEvent, matches, label, valid };
})();
