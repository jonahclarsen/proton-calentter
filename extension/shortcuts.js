(() => {
  'use strict';

  const defaults = {
    save: { key: 'Enter', meta: true, ctrl: false, alt: false, shift: false },
    navigate: { key: 'Enter', meta: false, ctrl: false, alt: false, shift: false },
    edit: { key: 'e', meta: false, ctrl: false, alt: false, shift: false },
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
    return { key: event.key.length === 1 ? event.key.toLowerCase() : event.key,
      meta: event.metaKey, ctrl: event.ctrlKey, alt: event.altKey, shift: event.shiftKey };
  }
  function matches(event, shortcut) {
    const actual = fromEvent(event);
    return Object.keys(actual).every(key => actual[key] === shortcut[key]);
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
